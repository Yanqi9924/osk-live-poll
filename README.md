# OSK Live Poll

A small Mentimeter-style live poll for the OSK Offsite 2026.

- **Participants**: open the site (or scan the QR), enter the code, answer on their phone. Anonymous.
- **Big screen**: `/present` (needs the presenter PIN). Shows the join QR, live charts, answer wall, word cloud and AI themes with drill-down. Floating emoji reactions.
- **Phone remote**: `/remote` (same PIN). Move slides, close voting, run AI grouping from anywhere in the room.
- **Export**: ⋯ menu → Download results (Excel), with a summary sheet and one sheet of raw answers per question.

## Settings (environment variables)

| Name | What it does |
|---|---|
| `PRESENTER_PIN` | PIN for `/present` and `/remote`. |
| `JOIN_CODE` | The code participants type. Fixed so it never changes on restart. |
| `ANTHROPIC_API_KEY` | Optional. Enables AI theme grouping with Claude. Without it, answers are grouped by keywords. |
| `AI_MODEL` | Optional. Defaults to `claude-opus-5-5`. |

## Hosting

`render.yaml` deploys it on Render's free plan (Singapore region): Render → New → Blueprint → pick this repo.
The free plan sleeps after 15 idle minutes and forgets answers when it restarts, so the presenter laptop keeps a copy
every 20 seconds and offers to restore it, and the ⋯ menu has Excel and JSON backups. Open `/present` a few minutes
before each session to wake it up.

## Local

```
npm install
PRESENTER_PIN=1234 JOIN_CODE=2030 npm start      # http://localhost:3000
node scripts/loadtest.js http://localhost:3000 2030 1234 150
```
