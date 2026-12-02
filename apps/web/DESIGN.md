# Chancery — Design System (`DESIGN.md`)

## Visual World
Light Editorial Swiss-Institutional Clearinghouse. Crisp alabaster mist ground paired with pure white `rounded-2xl` surfaces, Steel Sky slate hairlines, solid `#0C0D0D` action pills, Volcanic ember (`#FF4D1C`) strictly reserved for the signature Seal & Broadcast / Execute DvP wax-seal action, and Peacock emerald (`#0F766E` / `#ECFDF5`) for post-quantum verification & settled states. Zero violet/lavender, zero decorative glow, zero nested cards.

## Palette (Steel Sky × Volcanic × Peacock)
- **Ground (Alabaster Mist):** `#F7F8FA`
- **Card / Pane Surface:** `#FFFFFF` with `1px solid #E2E8F0` hairline and `shadow-[0_1px_2px_rgba(15,23,42,0.04)]`
- **Recessed Wells / Inputs (Steel Sky 0%):** `#F1F5F9` with `1px solid #CBD5E1` border
- **Primary Ink (Volcanic 0% / Steel Sky 100%):** `#0C0D0D` / `#0F172A`
- **Secondary / Muted Ink (Steel Sky 75% / 50%):** `#475569` / `#64748B`
- **Primary CTA Pills (`rounded-full`):** `#0C0D0D` with `#FFFFFF` text (`hover:bg-[#1E293B]`)
- **Signature Wax-Seal Action (`rounded-full`):** `#FF4D1C` with `#FFFFFF` text (`hover:bg-[#E03E11]`)
- **Secondary Pills (`rounded-full`):** `#F1F5F9` with `#0F172A` text and `1px solid #CBD5E1` border (`hover:bg-[#E2E8F0]`)
- **PQC Verified / Settled (Peacock):** `#ECFDF5` / `#F0FDFA` surface, `#99F6E4` border, `#0F766E` ink, `#1C9BB8` indicator accent
- **Slash / Tamper / Error (Volcanic):** `#FEF2F2` surface, `#FECACA` border, `#A10E0E` ink
- **Institutional / TTL Warning (Volcanic Amber):** `#FFFBEB` surface, `#FDE68A` border, `#B45309` ink

## Typography
- **Display:** `'Aeonik', var(--font-inter), sans-serif` (tracking `-0.035em` hero / `-0.02em` panes, weights `500–700`)
- **UI & Body:** `Inter` (`next/font/google`, weights `400–700`, `cv02`/`cv03`/`cv04`/`cv11`)
- **Data / Hashes / Prices:** `JetBrains Mono` (`next/font/google`, `font-variant-numeric: tabular-nums`)

## Craft Floor Rules
- No eyebrow/kicker labels above headings; no decorative `1. / 2. / 3.` section numbers.
- No nested cards; no one-sided colored border bars; no gradient text; no violet/purple/indigo/fuchsia anywhere.
- Floating centered pill top navbar (`max-w-[1160px]`); clean 1px hairlines; 180ms `cubic-bezier(0.16, 1, 0.3, 1)` state transitions; light `color-scheme`, themed browser selection, caret, focus rings, and slim `#E2E8F0` scrollbars.
