//! Message evidence for the CLI. Uses the existing Session index and its
//! commit fingerprints. Never evaluate a free-form Tantivy query from the CLI.
use super::*;
use crate::utils::system_reminder::{reminder_whitespace, strip_leading_system_reminder};
use myagents_agent_network_protocol::budget;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tantivy::collector::DocSetCollector;
use tantivy::query::{BooleanQuery, Occur, TermSetQuery};
use tantivy::tokenizer::{TokenStream, Tokenizer};
use unicode_segmentation::UnicodeSegmentation;

const EXPIRED: &str = "SESSION_CURSOR_EXPIRED";
const INVALID: &str = "SESSION_QUERY_INVALID";
const UNAVAILABLE: &str = "SESSION_INDEX_NOT_READY";
const TOO_LARGE: &str = "SESSION_RESULT_TOO_LARGE";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryRequest {
    owner: String,
    scope: Value,
    allowed: HashSet<String>,
    current: Option<String>,
    #[serde(default)]
    prior: HashSet<String>,
    #[serde(default)]
    uncertain: bool,
    cursor: Option<String>,
    query: Option<String>,
    #[serde(rename = "match")]
    mode: Option<String>,
    sort: Option<String>,
    role: Option<String>,
    since: Option<String>,
    until: Option<String>,
    limit: Option<usize>,
    #[serde(default)]
    remote: bool,
}

#[derive(Serialize, Deserialize)]
struct Evidence {
    turn: Option<String>,
    order: usize,
    time: Option<String>,
    state: Option<String>,
    collaboration: bool,
}

pub(super) fn visible_text(m: &Value) -> Option<(String, bool)> {
    if m["silentHeartbeat"] == true {
        return None;
    }
    let raw = &m["content"];
    if m["role"] == "user" {
        // Genuine user text can itself be a JSON array. Only unwrap a
        // stringified legacy text block when it carries a product envelope.
        let decoded;
        let blocks = if let Some(s) = raw.as_str() {
            if !s.trim_start().starts_with('[') || !s.contains("<system-reminder>") {
                return visible_user(s);
            }
            decoded = serde_json::from_str::<Value>(s).ok();
            match decoded.as_ref().and_then(Value::as_array) {
                Some(a)
                    if a.first().is_some_and(|b| {
                        b["text"]
                            .as_str()
                            .is_some_and(|s| s.trim_start().starts_with("<system-reminder>"))
                    }) =>
                {
                    a
                }
                _ => return visible_user(s),
            }
        } else {
            raw.as_array()?
        };
        let joined = blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        return visible_user(&joined);
    }
    if m["role"] != "assistant" {
        return None;
    }
    assistant_text(raw)
}

fn visible_user(raw: &str) -> Option<(String, bool)> {
    let text = strip_leading_system_reminder(raw);
    if !text.trim().is_empty() {
        return Some((text, false));
    }
    if crate::utils::system_reminder::leading_system_reminder_kind(raw)
        != Some("myagents-session-event")
    {
        return None;
    }
    let body = raw
        .trim_start_matches(reminder_whitespace)
        .strip_prefix("<system-reminder>")?
        .split_once("</system-reminder>")?
        .0
        .trim_start_matches(reminder_whitespace);
    let (attrs, rest) = body
        .strip_prefix("<myagents-session-event")?
        .split_once('>')?;
    // Node uses the first type attribute, including on malformed old events.
    if attrs
        .split(reminder_whitespace)
        .find(|s| s.starts_with("type=\""))
        != Some("type=\"send.request\"")
    {
        return None;
    }
    let payload = rest
        .split_once("<payload>")?
        .1
        .split_once("</payload>")?
        .0
        .trim_matches(reminder_whitespace);
    return (!payload.is_empty()).then(|| (payload.to_owned(), true));
}
fn assistant_text(raw: &Value) -> Option<(String, bool)> {
    let parsed: Value;
    let blocks = if let Some(s) = raw.as_str() {
        if !s.trim_start_matches(reminder_whitespace).starts_with('[') || !s.contains("\"type\"") {
            return Some((s.to_owned(), false));
        }
        parsed = serde_json::from_str(s.trim_matches(reminder_whitespace)).ok()?;
        parsed.as_array()?
    } else {
        raw.as_array()?
    };
    let mut texts = Vec::new();
    for block in blocks {
        if block["type"].as_str()? == "text" {
            texts.push(block["text"].as_str()?);
        }
    }
    Some((texts.join("\n\n"), false))
}

// Anchors round-trip unchanged through historyRead and the wire's JS
// string limits. Never emit an ID which the next command would normalize.
fn valid_anchor(m: &Value) -> bool {
    m["id"].as_str().is_some_and(|id| {
        !id.is_empty()
            && id.trim_matches(reminder_whitespace) == id
            && id.encode_utf16().count() <= 256
    })
}

pub(super) fn damaged(m: &Value) -> bool {
    if m["silentHeartbeat"] == true || !(m["role"] == "user" || m["role"] == "assistant") {
        return false;
    }
    !valid_anchor(m)
        || (m["role"] == "assistant" && visible_text(m).is_none())
        || (m["role"] == "user" && !m["content"].is_string() && !m["content"].is_array())
}

pub(super) fn turn_key(m: &Value, legacy: Option<&str>) -> Option<String> {
    m["turnId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|t| format!("t:{t}"))
        .or_else(|| legacy.filter(|s| !s.is_empty()).map(|id| format!("l:{id}")))
}

pub(super) fn project(m: &Value, turn: Option<String>, order: usize) -> (String, String) {
    let Some((text, collaboration)) = visible_text(m) else {
        return Default::default();
    };
    if text.trim().is_empty() || !valid_anchor(m) {
        return Default::default();
    }
    let evidence = Evidence {
        turn,
        order,
        time: m["timestamp"]
            .as_str()
            .filter(|t| t.encode_utf16().count() <= 128)
            .map(str::to_owned),
        state: m["transcriptState"]
            .as_str()
            .filter(|s| matches!(*s, "streaming" | "interrupted"))
            .map(str::to_owned),
        collaboration,
    };
    (text, serde_json::to_string(&evidence).unwrap_or_default())
}

struct Keywords {
    groups: Vec<Vec<String>>,
    mode: String,
}
fn terms(text: &str) -> Vec<(String, usize, usize)> {
    let mut tokenizer = tantivy_jieba::JiebaTokenizer {};
    let mut tokens = tokenizer.token_stream(text);
    let mut output = Vec::new();
    while tokens.advance() {
        let token = tokens.token();
        if token.text.chars().any(char::is_alphanumeric) {
            output.push((
                token.text.to_lowercase(),
                token.offset_from,
                token.offset_to,
            ));
        }
    }
    output
}

impl Keywords {
    fn new(input: &HistoryRequest) -> Result<Self, String> {
        let raw = input.query.as_deref().ok_or(INVALID)?.trim();
        let mode = input.mode.as_deref().unwrap_or("all");
        if raw.is_empty()
            || raw.chars().count() > budget("searchQueryCharacters")
            || raw.split_whitespace().count() > budget("searchKeywords")
            || !matches!(mode, "all" | "any" | "phrase")
        {
            return Err(INVALID.into());
        }
        let mut groups = Vec::new();
        for word in raw.split_whitespace() {
            let parts = terms(word);
            if parts.is_empty() || parts.iter().any(|(s, _, _)| s.len() >= 40) {
                return Err(INVALID.into());
            }
            let parts: Vec<_> = parts.into_iter().map(|t| t.0).collect();
            if !groups.contains(&parts) || mode == "phrase" {
                groups.push(parts);
            }
        }
        if mode == "phrase" {
            groups = vec![groups.into_iter().flatten().collect()];
        }
        Ok(Self {
            groups,
            mode: mode.into(),
        })
    }

    fn qualifies(&self, mask: u16) -> bool {
        mask > 0 && (self.mode == "any" || mask.count_ones() as usize == self.groups.len())
    }

    // One bit per user-supplied keyword. A bit never spans two messages.
    fn locate(&self, text: &str) -> (u16, Vec<(usize, u16)>, u32) {
        let tokens = terms(text);
        let mut mask = 0;
        let mut starts = Vec::new();
        let mut score = 0;
        for (i, parts) in self.groups.iter().enumerate() {
            let contiguous = tokens
                .windows(parts.len())
                .find(|w| w.iter().zip(parts).all(|(t, p)| &t.0 == p));
            let found = if let Some(hit) = contiguous {
                score += 10;
                Some(hit[0].1)
            } else if self.mode != "phrase"
                && parts.iter().all(|p| tokens.iter().any(|t| &t.0 == p))
            {
                tokens.iter().find(|t| parts.contains(&t.0)).map(|t| t.1)
            } else {
                None
            };
            if let Some(pos) = found {
                mask |= 1 << i;
                starts.push((pos, 1 << i));
            }
        }
        starts.sort_unstable();
        (
            mask,
            starts,
            score + 1000 / (tokens.len().min(1000) as u32 + 1),
        )
    }
}

fn timestamp(value: Option<&str>) -> Option<i64> {
    value
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.timestamp_millis())
}

fn excerpt(text: &str, at: usize) -> (String, usize, bool) {
    let max = budget("searchExcerptCharacters");
    let mut start = text[..at]
        .char_indices()
        .rev()
        .nth(59)
        .map(|(i, _)| i)
        .unwrap_or(0);
    // Return offsets in code points, while avoiding partial grapheme clusters.
    start = text[..at]
        .grapheme_indices(true)
        .rev()
        .find(|(i, _)| *i <= start)
        .map(|(i, _)| i)
        .unwrap_or(0);
    let mut length = 0;
    let mut end = start;
    for g in text[start..].graphemes(true) {
        length += g.chars().count();
        if length > max {
            break;
        }
        end += g.len();
    }
    (
        text[start..end].to_string(),
        text[..start].chars().count(),
        start > 0 || end < text.len(),
    )
}

struct Row {
    id: String,
    mask: u16,
    score: u32,
    order: usize,
    time: Option<i64>,
    chunks: Vec<(u16, Value)>,
}

fn row(
    text: &str,
    id: String,
    role: String,
    e: Evidence,
    mask: u16,
    starts: Vec<(usize, u16)>,
    score: u32,
) -> Row {
    let mut chunks: Vec<(u16, Value)> = Vec::new();
    let mut end = 0;
    for (pos, bit) in starts {
        if pos < end {
            if let Some((bits, _)) = chunks.last_mut() {
                *bits |= bit;
            }
            continue;
        }
        let (snippet, start, truncated) = excerpt(text, pos);
        end = text.char_indices().nth(start).map(|(i, _)| i).unwrap_or(0) + snippet.len();
        let mut c = json!({"messageId":id,"role":role,"timestamp":e.time,"text":snippet,"truncated":truncated});
        if truncated {
            c["start"] = json!(start);
        }
        if e.collaboration {
            c["kind"] = json!("collaboration_request");
        }
        if let Some(state) = &e.state {
            c["transcriptState"] = json!(state);
        }
        c["_anchor"] = json!(text[..pos].chars().count() - start);
        chunks.push((bit, c));
    }
    Row {
        id,
        mask,
        score,
        order: e.order,
        time: timestamp(e.time.as_deref()),
        chunks,
    }
}

struct Hit {
    id: String,
    first: String,
    score: (u32, bool, u32),
    latest: Option<i64>,
    chunks: Vec<Value>,
}
fn combine(id: &str, mut rows: Vec<Row>, keywords: &Keywords, recent: bool) -> Option<Hit> {
    let all = rows.iter().fold(0, |bits, r| bits | r.mask);
    if !keywords.qualifies(all) {
        return None;
    }
    let latest = rows.iter().filter_map(|r| r.time).max();
    let single = rows.iter().any(|r| r.mask == all);
    rows.sort_by(|a, b| {
        let priority = |r: &Row| {
            (
                recent && r.time == latest,
                r.mask.count_ones(),
                r.score,
                r.time,
            )
        };
        priority(b).cmp(&priority(a)).then(a.id.cmp(&b.id))
    });
    // Exact minimum cover over at most eight keyword bits. Iteration order
    // breaks ties by relevance. Recent mode must also exhibit the newest hit.
    let force_latest = recent && latest.is_some();
    let selected = if rows[0].mask == all {
        vec![0]
    } else {
        let mut best = vec![None; all as usize + 1];
        let initial = if force_latest { rows[0].mask } else { 0 };
        best[initial as usize] = Some(if force_latest { vec![0] } else { vec![] });
        let mut visited = HashSet::new();
        for (idx, r) in rows.iter().enumerate().skip(usize::from(force_latest)) {
            if !visited.insert(r.mask) {
                continue;
            }
            for mask in (0..all as usize).rev() {
                let next = mask | r.mask as usize;
                let Some(prev) = &best[mask] else { continue };
                if next != mask && best[next].as_ref().is_none_or(|v| v.len() > prev.len() + 1) {
                    let mut path = prev.clone();
                    path.push(idx);
                    best[next] = Some(path);
                }
            }
        }
        best.pop()??
    };
    let mut chosen = Vec::with_capacity(selected.len());
    let mut covered = 0;
    for (i, mut r) in rows.into_iter().enumerate() {
        if !selected.contains(&i) {
            continue;
        }
        r.chunks.retain(|(bits, _)| {
            let needed = *bits & !covered != 0;
            covered |= *bits;
            needed
        });
        chosen.push(r);
    }
    chosen.sort_by_key(|r| r.order);
    let first = chosen.first()?.id.clone();
    let score = (
        all.count_ones(),
        single,
        chosen.iter().map(|r| r.score).max().unwrap_or(0),
    );
    let chunks = chosen
        .into_iter()
        .flat_map(|r| r.chunks)
        .map(|(_, mut c)| {
            c["matchId"] = json!(first);
            c
        })
        .collect();
    Some(Hit {
        id: id.to_owned(),
        first,
        score,
        latest,
        chunks,
    })
}

pub(super) struct Snapshot {
    pub(super) touched: Instant,
    owner: String,
    scope: Value,
    current: Option<String>,
    prior: HashSet<String>,
    entries: Vec<Value>,
    proofs: source::Manifest,
    limit: usize,
    warnings: Vec<&'static str>,
    positions: HashMap<usize, String>,
}

fn check_history(cancellation: &query::Cancellation, deadline: Instant) -> Result<(), String> {
    if cancellation.check().is_err() || Instant::now() > deadline {
        return Err("SESSION_SEARCH_TIMEOUT".into());
    }
    Ok(())
}

impl SessionIndexState {
    fn collect_history(
        &self,
        input: &HistoryRequest,
        data: &Path,
        deadline: Instant,
        cancellation: &query::Cancellation,
    ) -> Result<Snapshot, String> {
        let keywords = Keywords::new(input)?;
        let recent = input.sort.as_deref() == Some("recent");
        let since = timestamp(input.since.as_deref());
        let until = timestamp(input.until.as_deref());
        if (input.since.is_some() && since.is_none())
            || (input.until.is_some() && until.is_none())
            || since.zip(until).is_some_and(|(start, end)| start >= end)
        {
            return Err(INVALID.into());
        }
        let single = input.scope["sessionId"].as_str();
        let mut warnings = Vec::new();
        let mut metadata = query::read_eligible_metadata(data, None, None)?;
        metadata.retain(|id, _| input.allowed.contains(id) && single.is_none_or(|s| s == id));
        // Bind the reader and fingerprints under the same commit lock.
        let (searcher, mut stamps) = {
            let _writer = self.writer.lock().map_err(|_| UNAVAILABLE)?;
            let loaded = self
                .index
                .load_metas()
                .map_err(|e| tantivy_error("read history commit", e))?;
            (
                self.reader.searcher(),
                loaded
                    .payload
                    .as_deref()
                    .and_then(source::decode)
                    .unwrap_or_default(),
            )
        };
        stamps.retain(|id, _| metadata.contains_key(id));
        if stamps.values().any(|s| s.unreadable) {
            warnings.push("HISTORY_UNREADABLE");
        }
        // An unindexed or changed title is not a candidate. Otherwise the
        // first page could fail a proof check for a cursor that does not exist.
        let visible = metadata.len();
        metadata.retain(|id, m| {
            let Some(stamp) = stamps.get(id) else {
                return false;
            };
            if stamp.metadata != source::metadata_hash(m) {
                return false;
            }
            if !stamp.json_snapshot && stamp.bytes != 0 {
                return true;
            }
            // A rewind can publish an authoritative, empty JSONL. It is
            // distinct from an empty prefix followed by newly written rows.
            let path = data.join("sessions").join(format!("{id}.jsonl"));
            match fs::metadata(&path) {
                Ok(file) => !stamp.json_snapshot && file.is_file() && file.len() == 0,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    stamp.json_snapshot == path.with_extension("json").exists()
                }
                Err(_) => false,
            }
        });
        if visible > 0 && metadata.is_empty() {
            return Err(UNAVAILABLE.into());
        }
        if metadata.len() != visible {
            warnings.push("INDEX_INCOMPLETE");
        }
        let f = &self.fields;
        let eligible = metadata
            .keys()
            .map(|id| Term::from_field_text(f.session_id, id));
        let words = keywords
            .groups
            .iter()
            .flatten()
            .map(|word| Term::from_field_text(f.history, word));
        let filter = BooleanQuery::new(vec![
            (Occur::Must, Box::new(TermSetQuery::new(eligible))),
            (Occur::Must, Box::new(TermSetQuery::new(words))),
        ]);
        let found = searcher
            .search(&filter, &DocSetCollector)
            .map_err(|e| tantivy_error("aggregate history matches", e))?;
        let mut turns: HashMap<(String, String), Vec<Row>> = HashMap::new();
        let mut uncertain = input.uncertain;
        let mut addresses: Vec<_> = found.into_iter().collect();
        addresses.sort_unstable();
        let mut cost = 0;
        for addr in addresses {
            check_history(cancellation, deadline)?;
            let doc = searcher
                .doc::<tantivy::TantivyDocument>(addr)
                .map_err(|e| tantivy_error("read history evidence", e))?;
            let session = get_text_field(&doc, f.session_id);
            let id = get_text_field(&doc, f.message_id);
            let role = get_text_field(&doc, f.role);
            if input.role.as_ref().is_some_and(|s| s != &role)
                || (Some(&session) == input.current.as_ref() && !input.prior.contains(&id))
            {
                continue;
            }
            let e: Evidence =
                serde_json::from_str(&get_text_field(&doc, f.evidence)).map_err(|_| UNAVAILABLE)?;
            let t = timestamp(e.time.as_deref());
            if since.is_some_and(|s| t.is_none_or(|v| v < s))
                || until.is_some_and(|s| t.is_none_or(|v| v >= s))
            {
                continue;
            }
            let text = get_text_field(&doc, f.history);
            let (mask, starts, score) = keywords.locate(&text);
            if mask == 0 {
                continue;
            }
            let turn = e.turn.clone().unwrap_or_else(|| {
                if keywords.groups.len() > 1 && keywords.mode == "all" {
                    uncertain = true;
                }
                format!("m:{id}")
            });
            let evidence = row(&text, id, role, e, mask, starts, score);
            cost += evidence.chunks.len() * 1024;
            if cost > 128 * 1024 * 1024 {
                return Err(TOO_LARGE.into());
            }
            turns.entry((session, turn)).or_default().push(evidence);
        }
        if uncertain {
            warnings.push("TURN_BOUNDARY_UNKNOWN");
        }
        let mut hits: Vec<_> = turns
            .into_iter()
            .filter_map(|((id, _), rows)| combine(&id, rows, &keywords, recent))
            .collect();
        hits.sort_by(|a, b| {
            let time = b.latest.cmp(&a.latest);
            let score = b.score.cmp(&a.score);
            (if recent {
                time.then(score)
            } else {
                score.then(time)
            })
            .then(a.id.cmp(&b.id))
            .then(a.first.cmp(&b.first))
        });
        let mut latest = HashMap::new();
        for h in &hits {
            latest
                .entry(h.id.clone())
                .and_modify(|v: &mut Option<i64>| *v = (*v).max(h.latest))
                .or_insert(h.latest);
        }
        let mut entries: Vec<Value> = Vec::new();
        let mut slots = HashMap::<String, usize>::new();
        let allow_title =
            single.is_none() && input.role.is_none() && since.is_none() && until.is_none();
        let mut ids: Vec<_> = metadata.keys().cloned().collect();
        ids.sort();
        let titles = ids
            .into_iter()
            .filter(|id| !latest.contains_key(id))
            .map(|id| Hit {
                id,
                first: String::new(),
                score: (0, false, 0),
                latest: None,
                chunks: vec![],
            });
        for hit in hits.into_iter().chain(titles) {
            check_history(cancellation, deadline)?;
            if single.is_none() {
                if let Some(slot) = slots.get(&hit.id) {
                    let previous = &mut entries[*slot];
                    let chunks = previous["chunks"].as_array_mut().ok_or(UNAVAILABLE)?;
                    if chunks.len() + hit.chunks.len() <= 2
                        && chunks.first().map(|c| &c["text"])
                            != hit.chunks.first().map(|c| &c["text"])
                    {
                        chunks.extend(hit.chunks);
                    } else {
                        previous["hasMoreMatches"] = json!(true);
                    }
                    continue;
                }
            }
            let meta = &metadata[&hit.id];
            let title = meta["title"]
                .as_str()
                .filter(|_| input.current.as_ref() != Some(&hit.id));
            let title_match =
                allow_title && title.is_some_and(|t| keywords.qualifies(keywords.locate(t).0));
            if hit.chunks.is_empty() && !title_match {
                continue;
            }
            let latest_at = latest
                .get(&hit.id)
                .copied()
                .flatten()
                .and_then(chrono::DateTime::from_timestamp_millis)
                .map(|t| t.to_rfc3339());
            let origin = match meta["origin"]["kind"].as_str() {
                Some(v @ ("desktop" | "automation" | "agent-channel" | "session-inbox")) => v,
                _ => "unknown",
            };
            let mut entry = json!({"sessionId":hit.id,"origin":origin,"lastActiveAt":meta["lastActiveAt"].as_str(),
                "latestMatchAt":latest_at,"title":title.map(|s|s.chars().take(160).collect::<String>()),
                "titleMatched":title_match,"chunks":hit.chunks,"hasMoreMatches":false});
            if title.is_some_and(|s| s.chars().count() > 160) {
                entry["titleTruncated"] = json!(true);
            }
            slots.insert(hit.id, entries.len());
            entries.push(entry);
        }
        stamps.retain(|id, _| slots.contains_key(id));
        Ok(Snapshot {
            owner: input.owner.clone(),
            scope: input.scope.clone(),
            entries,
            touched: Instant::now(),
            positions: HashMap::new(),
            current: input.current.clone(),
            prior: input.prior.clone(),
            warnings,
            proofs: stamps,
            limit: input.limit.unwrap_or(5).clamp(1, 20),
        })
    }
}

// Keep the keyword in view when reducing the context around a hit. The
// transient anchor is local to a frozen entry and never crosses the API.
fn compact_chunk(chunk: &mut Value, width: usize) -> Result<(), String> {
    let anchor = chunk
        .as_object_mut()
        .ok_or(UNAVAILABLE)?
        .remove("_anchor")
        .and_then(|v| v.as_u64())
        .ok_or(UNAVAILABLE)? as usize;
    let text = chunk["text"].as_str().ok_or(UNAVAILABLE)?;
    if width >= 160 || text.chars().count() <= width {
        return Ok(());
    }
    let mut start = 0;
    let mut snippet = String::new();
    let mut length = 0;
    for grapheme in text.graphemes(true) {
        let size = grapheme.chars().count();
        if start + size <= anchor.saturating_sub(width / 4) {
            start += size;
            continue;
        }
        if length + size > width {
            break;
        }
        snippet.push_str(grapheme);
        length += size;
    }
    if !snippet.is_empty() && start + length > anchor {
        chunk["text"] = json!(snippet);
        chunk["truncated"] = json!(true);
        chunk["start"] = json!(chunk["start"].as_u64().unwrap_or_default() + start as u64);
    }
    Ok(())
}

impl Snapshot {
    fn page(
        &mut self,
        input: &HistoryRequest,
        data: &Path,
        start: usize,
        deadline: Instant,
        cancellation: &query::Cancellation,
    ) -> Result<Value, String> {
        check_history(cancellation, deadline)?;
        if self.owner != input.owner
            || self.scope != input.scope
            || self.current != input.current
            || self.prior != input.prior
            || self.touched.elapsed() >= query::IDLE_TTL
        {
            return Err(EXPIRED.into());
        }
        let single = self.scope["sessionId"].is_string();
        let meta = query::read_eligible_metadata(data, None, None)?;
        if self.entries.iter().any(|h| {
            h["sessionId"]
                .as_str()
                .is_none_or(|id| !input.allowed.contains(id) || !meta.contains_key(id))
        }) {
            return Err(EXPIRED.into());
        }
        let mut result = json!({"scope":self.scope,"hits":[],"warnings":self.warnings,
            "coverage":if self.warnings.is_empty() {"indexed"} else {"partial"},
            "pageUnit":if single{"turn"}else{"session"},"nextCursor":null});
        let mut next = start;
        let mut checked = HashSet::new();
        for entry in self.entries.iter().skip(start).take(self.limit) {
            check_history(cancellation, deadline)?;
            let id = entry["sessionId"].as_str().ok_or(EXPIRED)?;
            if checked.insert(id) {
                let stamp = self.proofs.get(id).ok_or(EXPIRED)?;
                if stamp.metadata != source::metadata_hash(&meta[id])
                    || !source::still_current(
                        data,
                        id,
                        &meta[id],
                        stamp,
                        (input.current.as_deref() == Some(id)).then_some(&input.prior),
                    )
                {
                    return Err(EXPIRED.into());
                }
            }
            let mut accepted = None;
            for width in [160, 80, 40, 16] {
                let mut item = entry.clone();
                let chunks = item["chunks"].as_array_mut().ok_or(UNAVAILABLE)?;
                if width < 160
                    && !single
                    && chunks.len() == 2
                    && chunks[0]["matchId"] != chunks[1]["matchId"]
                {
                    chunks.pop();
                    item["hasMoreMatches"] = json!(true);
                }
                if width < 160 {
                    if let Some(title) =
                        item["title"].as_str().filter(|s| s.chars().count() > width)
                    {
                        item["title"] = json!(title.chars().take(width).collect::<String>());
                        item["titleTruncated"] = json!(true);
                    }
                }
                let chunks = item["chunks"].as_array_mut().ok_or(UNAVAILABLE)?;
                for chunk in chunks.iter_mut() {
                    compact_chunk(chunk, width)?;
                }
                let mut candidate = result.clone();
                let hits = candidate["hits"].as_array_mut().ok_or(UNAVAILABLE)?;
                if single && !hits.is_empty() {
                    hits[0]["chunks"]
                        .as_array_mut()
                        .ok_or(UNAVAILABLE)?
                        .append(chunks);
                } else {
                    hits.push(item)
                }
                let count: usize = hits
                    .iter()
                    .flat_map(|h| h["chunks"].as_array().into_iter().flatten())
                    .filter_map(|c| c["text"].as_str())
                    .map(|s| s.chars().count())
                    .sum();
                let reserve = if input.remote {
                    1200 + 130 * hits.len()
                } else {
                    720
                };
                let bytes = serde_json::to_vec(&candidate).map_err(|_| TOO_LARGE)?.len();
                if count <= budget("searchPageCharacters")
                    && bytes + reserve <= budget("searchPageBytes")
                {
                    accepted = Some(candidate);
                    break;
                }
            }
            let Some(candidate) = accepted else {
                if next == start {
                    return Err(TOO_LARGE.into());
                }
                break;
            };
            next += 1;
            result = candidate;
        }
        // Do not extend a cursor's lifetime after its caller went away.
        check_history(cancellation, deadline)?;
        let more = next < self.entries.len();
        if more {
            let token = self
                .positions
                .entry(next)
                .or_insert_with(|| uuid::Uuid::new_v4().to_string());
            result["nextCursor"] = json!(token);
        }
        if single && !self.entries.is_empty() {
            result["hits"][0]["hasMoreMatches"] = json!(more)
        }
        self.touched = Instant::now();
        Ok(result)
    }
}

// The blocking worker can outlive an abandoned HTTP future. Share the
// desktop collector's cancellation signal without sharing its query identity.
struct CancelOnDrop(Arc<query::Cancellation>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl SessionIndex {
    pub(crate) async fn history(self: &Arc<Self>, input: HistoryRequest) -> Result<Value, String> {
        self.prune_searches();
        let deadline = Instant::now() + Duration::from_secs(14);
        let permit = tokio::time::timeout(
            Duration::from_secs(3),
            self.queries.gate.clone().acquire_owned(),
        )
        .await
        .map_err(|_| "SESSION_SEARCH_TIMEOUT")?
        .map_err(|_| UNAVAILABLE)?;
        let index = self.clone();
        let cancellation = Arc::new(query::Cancellation::default());
        let _guard = CancelOnDrop(cancellation.clone());
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            index.with_recovery("CLI history", |state| {
                check_history(&cancellation, deadline)?;
                if let Some(token) = &input.cursor {
                    let mut pages = state.history_pages.lock().map_err(|_| UNAVAILABLE)?;
                    for snapshot in pages.values_mut() {
                        let pos = snapshot
                            .positions
                            .iter()
                            .find_map(|(k, v)| (v == token).then_some(*k));
                        if let Some(start) = pos {
                            return snapshot.page(
                                &input,
                                &index.data_dir,
                                start,
                                deadline,
                                &cancellation,
                            );
                        }
                    }
                    return Err(EXPIRED.into());
                }
                let mut snapshot =
                    state.collect_history(&input, &index.data_dir, deadline, &cancellation)?;
                let page = snapshot
                    .page(&input, &index.data_dir, 0, deadline, &cancellation)
                    .map_err(|error| {
                        if error == EXPIRED {
                            UNAVAILABLE.to_string()
                        } else {
                            error
                        }
                    })?;
                check_history(&cancellation, deadline)?;
                if page["nextCursor"].is_string() {
                    let mut pages = state.history_pages.lock().map_err(|_| UNAVAILABLE)?;
                    if pages.len() >= 16 {
                        if let Some(id) = pages
                            .iter()
                            .min_by_key(|(_, s)| s.touched)
                            .map(|(id, _)| id.clone())
                        {
                            pages.remove(&id);
                        }
                    }
                    pages.insert(uuid::Uuid::new_v4().to_string(), snapshot);
                }
                Ok(page)
            })
        })
        .await
        .map_err(|_| UNAVAILABLE)?
    }
}

#[test]
fn canceled_or_expired_page_cannot_read_or_renew_a_cursor() {
    let input: HistoryRequest = serde_json::from_value(json!({
        "owner": "owner", "allowed": ["sample"], "scope": {"agentId": "agent"},
        "cursor": "cursor"
    }))
    .unwrap();
    let touched = Instant::now();
    let mut snapshot = Snapshot {
        owner: input.owner.clone(),
        scope: input.scope.clone(),
        current: None,
        prior: HashSet::new(),
        touched,
        entries: vec![json!({"sessionId":"sample"}); 3],
        proofs: HashMap::new(),
        limit: 1,
        warnings: vec![],
        positions: HashMap::from([(1, "cursor".to_string())]),
    };
    let temp = tempfile::tempdir().unwrap();
    // Without the early check this nonexistent store gives a different error.
    let missing = temp.path().join("missing");
    for canceled in [true, false] {
        let signal = query::Cancellation::default();
        let deadline = if canceled {
            signal.cancel();
            Instant::now() + Duration::from_secs(10)
        } else {
            Instant::now() - Duration::from_secs(1)
        };
        for start in [0, 1] {
            assert_eq!(
                snapshot
                    .page(&input, &missing, start, deadline, &signal)
                    .unwrap_err(),
                "SESSION_SEARCH_TIMEOUT"
            );
            assert_eq!(snapshot.touched, touched);
            assert_eq!(snapshot.positions.len(), 1);
        }
    }
}
