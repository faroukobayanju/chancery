# Chancery — Design System (`DESIGN.md`)

## Visual World
Swiss Private Clearinghouse × Obsidian Execution Terminal. High-contrast obsidian ground paired with cool Steel Sky slate surfaces, razor-sharp Volcanic ember wax-seal actions, and Peacock emerald strictly reserved for post-quantum verification & settled states. Zero violet/lavender, zero decorative glow, zero nested cards.

## Palette (from User Swatches)
- **Ground (Volcanic 0%):** `#0C0D0D`
- **Primary Surface (Steel Sky 100%):** `#0F172A`
- **Elevated Surface:** `#162033`
- **Hairline Border:** `#243247` (default), `#475569` (Steel Sky 75%, active/hover)
- **Primary Ink (Steel Sky 0%):** `#F1F5F9`
- **Secondary Ink (Steel Sky 25% / 50%):** `#CBD5E1` / `#94A3B8`
- **Primary Action / Wax Seal (Volcanic 75%):** `#FF4D1C` (hover `#E03E11`)
- **Institutional / TTL Accent (Volcanic 100%):** `#FFB347`
- **PQC Verified / Settled (Peacock):** `#0B3D2E` surface, `#0F766E` border, `#1C9BB8` / `#34D399` crisp indicator
- **Slash / Tamper / Error (Volcanic 25% / 50%):** `#3A0A0A` surface, `#A10E0E` border, `#FF6B4A` ink

## Typography
- **Display:** `'Aeonik', var(--font-inter), sans-serif` (tracking `-0.025em`, weights `500–700`)
- **UI & Body:** `Inter` (`next/font/google`, weights `400–700`, `cv02`/`cv03`/`cv04`/`cv11`)
- **Data / Hashes / Prices:** `JetBrains Mono` (`next/font/google`, `font-variant-numeric: tabular-nums`)

## Craft Floor Rules
- No eyebrow/kicker labels above headings; no decorative `1. / 2. / 3.` section numbers.
- No nested cards; no one-sided colored border bars; no gradient text; no violet/purple anywhere.
- Single-row 56px institutional top bar; clean 1px hairlines; 180ms `cubic-bezier(0.16, 1, 0.3, 1)` state transitions; themed browser selection, caret, focus rings, and scrollbars.
