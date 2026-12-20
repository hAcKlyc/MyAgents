//! Desktop-only query semantics. One scorer per distinct literal lets us
//! keep phrase positions inside a document and AND coverage inside a turn.
use super::*;
use std::cmp::{Ordering as Rank, Reverse};
use tantivy::query::{ConstScoreQuery, EnableScoring, PhraseQuery, TermQuery};
use tantivy::schema::{Field, IndexRecordOption};
use tantivy::DocSet;

pub(super) struct Plan {
    parts: Vec<Vec<(usize, String)>>,
    alternatives: Vec<u128>,
}

fn tokens(s: &str) -> Vec<(usize, String)> {
    let mut tokenizer = tokenizer::build_chinese_tokenizer();
    let mut out = Vec::new();
    tokenizer
        .token_stream(s)
        .process(&mut |t| out.push((t.position, t.text.clone())));
    out
}

impl Plan {
    pub(super) fn parse(s: &str) -> Result<Self, String> {
        let mut parts = Vec::new();
        let mut alternatives = Vec::new();
        let mut mask = 0u128;
        let mut rest = s.trim();
        let invalid = "Query parse error: expected words or a closed phrase";
        while !rest.is_empty() {
            let (literal, tail) = if let Some(after) = rest.strip_prefix('"') {
                let (value, tail) = after.split_once('"').ok_or(invalid)?;
                if !tail.is_empty() && !tail.starts_with(char::is_whitespace) {
                    return Err(invalid.into());
                }
                (value, tail)
            } else {
                let (value, tail) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
                if value == "OR" {
                    if mask == 0 {
                        return Err(invalid.into());
                    }
                    alternatives.push(mask);
                    mask = 0;
                    rest = tail.trim_start();
                    continue;
                }
                if value.contains('"') {
                    return Err(invalid.into());
                }
                (value, tail)
            };
            let literal = literal.trim();
            if literal.is_empty() {
                return Err(invalid.into());
            }
            if !rest.starts_with('"')
                && literal
                    .split_once(':')
                    .is_some_and(|(field, _)| field.chars().all(char::is_alphanumeric))
            {
                return Err("Query parse error: Field does not exist. Quote literal text.".into());
            }
            let terms = tokens(literal);
            if terms.is_empty() || !terms.iter().any(|(_, t)| !t.trim().is_empty()) {
                return Err(invalid.into());
            }
            let bit = parts.iter().position(|t| t == &terms).unwrap_or_else(|| {
                parts.push(terms);
                parts.len() - 1
            });
            mask |= 1u128
                .checked_shl(bit as u32)
                .ok_or("Query parse error: too many search terms")?;
            rest = tail.trim_start();
        }
        if mask == 0 {
            return Err(invalid.into());
        }
        alternatives.push(mask);
        Ok(Self {
            parts,
            alternatives,
        })
    }
    fn complete(&self, mask: u128) -> bool {
        self.alternatives.iter().any(|group| mask & group == *group)
    }
    pub(super) fn terms(&self, mask: u128) -> Vec<String> {
        let mut terms: Vec<_> = self
            .parts
            .iter()
            .enumerate()
            .filter(|(n, _)| mask & (1 << n) != 0)
            .flat_map(|(_, tokens)| tokens.iter().map(|(_, t)| t.clone()))
            .filter(|s| !s.trim().is_empty())
            .collect();
        terms.sort_by_cached_key(|s| (Reverse(s.len()), s.clone()));
        terms.dedup();
        terms
    }
    // Titles are mutable metadata, never trust the indexed title copies.
    pub(super) fn title(&self, title: &str) -> u128 {
        let words = tokens(title);
        let mut mask = 0;
        for (bit, part) in self.parts.iter().enumerate() {
            if words.iter().any(|(pos, word)| {
                word == &part[0].1
                    && part
                        .iter()
                        .skip(1)
                        .all(|(offset, w)| words.iter().any(|(p, v)| *p == pos + offset && v == w))
            }) {
                mask |= 1 << bit;
            }
        }
        if self.complete(mask) {
            mask
        } else {
            0
        }
    }
    fn queries(&self, field: Field) -> Vec<Box<dyn Query>> {
        self.parts
            .iter()
            .map(|tokens| {
                let mut terms: Vec<_> = tokens
                    .iter()
                    .map(|(offset, text)| (*offset, Term::from_field_text(field, text)))
                    .collect();
                if terms.len() == 1 {
                    Box::new(TermQuery::new(
                        terms.remove(0).1,
                        IndexRecordOption::WithFreqs,
                    )) as Box<dyn Query>
                } else {
                    Box::new(PhraseQuery::new_with_offset(terms))
                }
            })
            .collect()
    }
}

#[derive(Clone, Copy)]
pub(super) struct Proof {
    pub address: DocAddress,
    pub mask: u128,
    order: u64,
    score: Score,
}

#[derive(Clone)]
pub(super) struct Occurrence {
    pub fragments: Vec<Proof>,
    pub score: Score,
    order: u64,
}
impl Occurrence {
    fn single(proof: Proof) -> Self {
        Self {
            fragments: vec![proof],
            score: proof.score,
            order: proof.order,
        }
    }
    pub(super) fn rank(&self) -> u8 {
        if self.fragments.len() == 1 {
            2
        } else {
            1
        }
    }
    fn compare(&self, other: &Self, relevant: bool) -> Rank {
        let quality = self
            .rank()
            .cmp(&other.rank())
            .then_with(|| self.score.total_cmp(&other.score));
        let time = self.order.cmp(&other.order);
        (if relevant {
            quality.then(time)
        } else {
            time.then(quality)
        })
        .then_with(|| self.fragments[0].address.cmp(&other.fragments[0].address))
    }
}

#[derive(Default)]
struct Group {
    coverage: u128,
    proofs: Vec<Proof>,
}
impl Group {
    fn finish(mut self, plan: &Plan, relevant: bool) -> Option<Occurrence> {
        if !plan.complete(self.coverage) {
            return None;
        }
        if let Some(best) = self
            .proofs
            .iter()
            .filter(|p| plan.complete(p.mask))
            .max_by(|a, b| {
                let score = a.score.total_cmp(&b.score);
                if relevant {
                    score.then(a.order.cmp(&b.order))
                } else {
                    a.order.cmp(&b.order).then(score)
                }
            })
        {
            return Some(Occurrence::single(*best));
        }
        self.proofs.sort_by_key(|p| (p.order, p.address));
        let group = plan
            .alternatives
            .iter()
            .find(|m| self.coverage & **m == **m)?;
        let mut seen = 0;
        self.proofs.retain(|p| {
            let added = p.mask & group & !seen;
            seen |= added;
            added != 0
        });
        Some(Occurrence {
            score: self.proofs.iter().map(|p| p.score).sum(),
            order: self.proofs[0].order,
            fragments: self.proofs,
        })
    }
}

#[derive(Default)]
struct Matches {
    best: Option<Proof>,
    turns: HashMap<String, Group>,
    ungrouped: Vec<Occurrence>,
}

impl Plan {
    // Global collection keeps a single winner per Session for complete
    // documents. Decode turn keys only for split matches or navigation.
    pub(super) fn collect(
        &self,
        searcher: &Searcher,
        fields: &SessionFields,
        filters: &DesktopFilters,
        metadata: &HashMap<String, Value>,
        selected: Option<&str>,
        cancel: &Cancellation,
    ) -> Result<HashMap<String, Vec<Occurrence>>, String> {
        let mut weights = Vec::new();
        let scoring = if filters.relevant {
            EnableScoring::enabled_from_searcher(searcher)
        } else {
            EnableScoring::disabled_from_searcher(searcher)
        };
        let failure = |e| tantivy_error("Desktop history search", e);
        for query in self.queries(fields.content) {
            let mut clauses: Vec<(Occur, Box<dyn Query>)> = vec![(Occur::Must, query)];
            if let Some(speaker) = filters.speaker {
                let role = match speaker {
                    Speaker::User => "user",
                    Speaker::Assistant => "assistant",
                };
                clauses.push((
                    Occur::Must,
                    Box::new(ConstScoreQuery::new(
                        Box::new(TermQuery::new(
                            Term::from_field_text(fields.role, role),
                            IndexRecordOption::Basic,
                        )),
                        0.0,
                    )),
                ));
            }
            if let Some(id) = selected {
                clauses.push((
                    Occur::Must,
                    Box::new(ConstScoreQuery::new(
                        Box::new(TermQuery::new(
                            Term::from_field_text(fields.session_id, id),
                            IndexRecordOption::Basic,
                        )),
                        0.0,
                    )),
                ));
            }
            weights.push(
                BooleanQuery::new(clauses)
                    .weight(scoring)
                    .map_err(failure)?,
            );
        }
        let mut turn_columns = Vec::new();
        let mut matched: HashMap<String, Matches> = HashMap::new();
        for (segment, reader) in searcher.segment_readers().iter().enumerate() {
            cancel.check()?;
            let columns = reader.fast_fields();
            let ids = columns
                .str("session_id")
                .map_err(failure)?
                .ok_or("Missing session ID column")?;
            let turns = columns
                .str("turn_key")
                .map_err(failure)?
                .ok_or("Missing turn column")?;
            let order = columns.u64("position").map_err(failure)?;
            let mut local: HashMap<u64, Matches> = HashMap::new();
            let mut winners = vec![None::<Proof>; ids.num_terms()];
            let mut scorers = weights
                .iter()
                .map(|w| w.scorer(reader, 1.))
                .collect::<tantivy::Result<Vec<_>>>()
                .map_err(failure)?;
            let mut count = 0;
            loop {
                let doc = scorers.iter().map(|s| s.doc()).min().unwrap_or(TERMINATED);
                if doc == TERMINATED {
                    break;
                }
                if count % 1024 == 0 {
                    cancel.check()?;
                }
                count += 1;
                let mut mask = 0;
                let mut score = 0.;
                for (bit, scorer) in scorers.iter_mut().enumerate() {
                    if scorer.doc() == doc {
                        mask |= 1 << bit;
                        if filters.relevant {
                            score += scorer.score();
                        }
                        scorer.advance();
                    }
                }
                if reader.alive_bitset().is_some_and(|a| !a.is_alive(doc)) {
                    continue;
                }
                let Some(ord) = ids.term_ords(doc).next() else {
                    continue;
                };
                let proof = Proof {
                    address: DocAddress::new(segment as u32, doc),
                    mask,
                    order: order.first(doc).unwrap_or(0),
                    score,
                };
                if selected.is_none() && self.complete(mask) {
                    let best = &mut winners[ord as usize];
                    if best.is_none_or(|b| {
                        if filters.relevant {
                            (score, proof.order) > (b.score, b.order)
                        } else {
                            proof.order > b.order
                        }
                    }) {
                        *best = Some(proof);
                    }
                    continue;
                }
                let mut key = String::new();
                if let Some(turn) = turns.term_ords(doc).next() {
                    turns
                        .ord_to_str(turn, &mut key)
                        .map_err(|e| failure(e.into()))?;
                }
                if key.is_empty() {
                    if self.complete(mask) {
                        local
                            .entry(ord)
                            .or_default()
                            .ungrouped
                            .push(Occurrence::single(proof));
                    }
                    continue;
                }
                let group = local.entry(ord).or_default().turns.entry(key).or_default();
                group.coverage |= mask;
                group.proofs.push(proof);
            }
            for (ord, best) in winners.into_iter().enumerate() {
                if let Some(proof) = best {
                    let row = local.entry(ord as u64).or_default();
                    row.best = Some(proof);
                }
            }
            turn_columns.push(turns);
            for (ord, mut rows) in local {
                let mut id = String::new();
                ids.ord_to_str(ord, &mut id)
                    .map_err(|e| failure(e.into()))?;
                if !metadata.contains_key(&id) {
                    continue;
                }
                let session = matched.entry(id).or_default();
                if let Some(best) = rows.best {
                    if session.best.is_none_or(|b| {
                        if filters.relevant {
                            (best.score, best.order) > (b.score, b.order)
                        } else {
                            best.order > b.order
                        }
                    }) {
                        session.best = Some(best);
                    }
                }
                session.ungrouped.append(&mut rows.ungrouped);
                for (key, mut group) in rows.turns {
                    let entry = session.turns.entry(key).or_default();
                    entry.coverage |= group.coverage;
                    entry.proofs.append(&mut group.proofs);
                }
            }
        }
        let mut result = HashMap::new();
        for (id, mut matches) in matched {
            cancel.check()?;
            let mut hits = matches.ungrouped;
            if let Some(best) = matches.best {
                // Decode only if a split match could displace the complete
                // document from the same turn, including across segments.
                if !filters.relevant && !matches.turns.is_empty() {
                    let column = &turn_columns[best.address.segment_ord as usize];
                    if let Some(ord) = column.term_ords(best.address.doc_id).next() {
                        let mut key = String::new();
                        column
                            .ord_to_str(ord, &mut key)
                            .map_err(|e| failure(e.into()))?;
                        matches.turns.remove(&key);
                    }
                }
                hits.push(Occurrence::single(best));
            }
            hits.extend(
                matches
                    .turns
                    .into_values()
                    .filter_map(|g| g.finish(self, filters.relevant)),
            );
            if !hits.is_empty() {
                if selected.is_none() {
                    let best = hits
                        .into_iter()
                        .max_by(|a, b| a.compare(b, filters.relevant))
                        .unwrap();
                    result.insert(id, vec![best]);
                } else {
                    hits.sort_by(|a, b| b.compare(a, filters.relevant));
                    result.insert(id, hits);
                }
            }
        }
        Ok(result)
    }
}
