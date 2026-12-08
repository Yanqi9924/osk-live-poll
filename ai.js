// Groups open-ended answers into themes. Uses Claude when ANTHROPIC_API_KEY is
// set, otherwise (or if the call fails) a simple keyword grouping so the
// button always gives the presenter something to show.

const Anthropic = require('@anthropic-ai/sdk');
const { z } = require('zod');
const { zodOutputFormat } = require('@anthropic-ai/sdk/helpers/zod');

const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';

const GroupingSchema = z.object({
  categories: z.array(z.object({
    name: z.string(),
    emoji: z.string(),
    summary: z.string(),
    answer_numbers: z.array(z.number().int()),
  })),
});

async function groupAnswers(question, answers) {
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      return await groupWithClaude(question, answers);
    } catch (e) {
      console.error('Claude grouping failed, using keyword fallback:', e.message);
      const g = keywordGroups(answers);
      return { ...g, note: 'AI was unavailable, so answers were grouped by keywords.' };
    }
  }
  return { ...keywordGroups(answers), note: 'No AI key set, so answers were grouped by keywords.' };
}

async function groupWithClaude(question, answers) {
  const client = new Anthropic({ timeout: 90_000, maxRetries: 2 });
  const k = answers.length < 12 ? '2 to 4' : answers.length < 40 ? '3 to 6' : '4 to 8';
  const list = answers.map((a, i) => `${i + 1}. ${a.text}`).join('\n');
  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: 'low', format: zodOutputFormat(GroupingSchema) },
    system:
      'You group anonymous answers from a live poll at a company leadership offsite into clear themes for display on a big screen. ' +
      'Theme names are short (2 to 5 words), positive or neutral in tone, in plain business English. ' +
      'Each summary is one sentence describing what people in that theme said. Give each theme one fitting emoji. ' +
      'Put every answer number in exactly one theme. Answers that are blank, jokes or fit nowhere go in a theme named "Other thoughts". ' +
      'Order themes from most to fewest answers.',
    messages: [{
      role: 'user',
      content: `Question: ${question}\n\nGroup these ${answers.length} answers into ${k} themes.\n\n<answers>\n${list}\n</answers>`,
    }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) throw new Error('No usable AI output');

  const seen = new Set();
  const categories = [];
  for (const c of response.parsed_output.categories) {
    const ids = [];
    for (const n of c.answer_numbers) {
      const a = answers[n - 1];
      if (a && !seen.has(a.id)) { seen.add(a.id); ids.push(a.id); }
    }
    if (ids.length) categories.push({ name: c.name.trim(), emoji: c.emoji.trim(), summary: c.summary.trim(), ids });
  }
  const missing = answers.filter((a) => !seen.has(a.id)).map((a) => a.id);
  if (missing.length) {
    const other = categories.find((c) => /^other/i.test(c.name));
    if (other) other.ids.push(...missing);
    else categories.push({ name: 'Other thoughts', emoji: '💭', summary: 'Answers that did not fit the main themes.', ids: missing });
  }
  categories.sort((a, b) => b.ids.length - a.ids.length);
  return { categories, method: 'ai', model: MODEL };
}

// ---------- fallback ----------
const STOP = new Set(('a an the and or but if of to in on for with at by from as is are was were be been being it its this that these those ' +
  'we our us you your i me my they them their he she his her not no do does did done have has had can could should would will shall may might must ' +
  'more most less very so too also just than then there here what which who whom when where why how all any each every some such only own same ' +
  'into over under about after before between through during again further once both few other osk group one two days past ahead towards toward 2030 ' +
  'think thing things lot get got make made long term keep better need needs want like really important takeaway idea suggestion consider work working').split(/\s+/));

function words(text) {
  return [...new Set(text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => (w.length > 4 && w.endsWith('s') && !/(ss|us|is)$/.test(w) ? w.slice(0, -1) : w)))];
}

function keywordGroups(answers) {
  const freq = new Map();
  const toks = answers.map((a) => words(a.text));
  toks.forEach((ws) => ws.forEach((w) => freq.set(w, (freq.get(w) || 0) + 1)));
  const remaining = new Set(answers.map((_, i) => i));
  const categories = [];
  const max = answers.length < 12 ? 3 : 6;
  while (categories.length < max) {
    let best = null; let bestCount = 1;
    for (const [w] of freq) {
      let c = 0;
      for (const i of remaining) if (toks[i].includes(w)) c++;
      if (c > bestCount) { best = w; bestCount = c; }
    }
    if (!best) break;
    const ids = [];
    for (const i of [...remaining]) if (toks[i].includes(best)) { ids.push(answers[i].id); remaining.delete(i); }
    categories.push({ name: best[0].toUpperCase() + best.slice(1), emoji: '🔹', summary: `Answers mentioning “${best}”.`, ids });
    freq.delete(best);
  }
  if (remaining.size) categories.push({ name: 'Other thoughts', emoji: '💭', summary: 'Answers that did not share a common keyword.', ids: [...remaining].map((i) => answers[i].id) });
  return { categories, method: 'keywords' };
}

module.exports = { groupAnswers, keywordGroups };
