# Worker Agent avatars

Nine original avatars generated with the built-in OpenAI ImageGen tool, one image per prompt. The bundled files are 128 × 128 WebP images for the 32px Worker rows. The export resizes and encodes the artwork without changing the composition.

The asset order in `index.ts` maps each Worker’s persisted ID to one portrait. Keep that order stable so existing Workers retain their avatars.

## ImageGen prompts

The prompt below uses the subject and background from each row.

> Single square product avatar for a desktop AI agent sidebar. Show only {subject}. Front-facing close-up head, perfectly centered, filling 68% of the square, generous clear safe area on every side. Full-bleed solid {background} background. Cohesive collectible art direction: tactile matte clay, restrained modern forms, very soft diffuse studio light, subtle contact shadow, rich but muted warm colors, playful editorial character, big readable silhouette and clear eyes legible at 28 px. No shoulders, text, letters, logos, badges, border, decoration, complex textures or extra props. One character, one image.

| Asset | Subject | Background |
| --- | --- | --- |
| `orbit.webp` | A round burnt-orange astronaut robot with a dark espresso visor, two bright cream dot eyes and a tiny ivory antenna | Pale apricot |
| `sprout.webp` | A moss-green robot with a flat-bottom pebble head, two dark capsule eyes and a small two-leaf sprout on its crown | Soft celadon |
| `bolt.webp` | A square lilac robot with softly rounded corners, two small dark eyes, and a tiny orange lightning-shaped crest | Dusty lavender |
| `bubble.webp` | A cobalt-blue robot with a round dome head, two big cream oval eyes and small cushioned headphone-like ears | Powder blue |
| `honey.webp` | A golden ochre robot with a rounded hexagonal head, two black pill-shaped eyes and a small ivory top bobble | Buttercream |
| `blush.webp` | A coral-pink robot with a soft triangular head, two espresso dot eyes and two rounded asymmetrical side fins | Pale rose |
| `chess.webp` | An off-white ceramic robot with a rounded rectangular head, deep charcoal face panel and white dot eyes, plus a small mint cap | Warm pebble gray |
| `wave.webp` | A teal robot with a gently crescent-shaped head, two dark round eyes and a single curved blue crest | Light seafoam |
| `plum.webp` | A rich plum-purple robot with a round head, apricot dot eyes and two low oval cat-like ears | Soft mauve |
