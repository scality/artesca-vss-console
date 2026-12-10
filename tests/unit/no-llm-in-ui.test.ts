// The owner's rule: the console's UI never mentions the LLM. When the AI Factory
// has the box in its other GPU mode, the console says "VSS is not running." and
// nothing about what the box serves instead.
//
// This scans every source file under src/ for "LLM" outside comments and log
// lines. Two spellings are not "the LLM" and pass: an environment-variable or
// identifier name in SCREAMING_SNAKE (`LLM_BASE_URL`, `VLLM_GPU_MEMORY_UTILIZATION`)
// and the inference engine's product name, vLLM. What remains is listed in
// ALLOWED, each with its reason: the VSS agent's own reasoning model, which is a
// VSS component and configured from /agent, not the AI Factory's LLM. A new
// mention anywhere else fails here.
//
// The box mode's name (`llm`) cannot be found statically — it is data — so the
// render tests pin it instead: start-vss-panel.test.tsx, ai-factory-link.test.tsx
// and tests/e2e/box-mode.spec.ts assert no /llm/i in what the pause screens show.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(process.cwd(), "src");

/** file → substrings of the (comment-stripped) line that may say "LLM", with why. */
const ALLOWED: Record<string, { text: string; why: string }[]> = {
  "src/app/agent/page.tsx": [
    { text: "The prompt and LLM default are also enforced", why: "the VSS agent's reasoning model" },
    { text: "pins the LLM off the", why: "the VSS agent's reasoning model" },
    { text: "LLM model", why: "the VSS agent's reasoning model (a form label)" },
    { text: "switch the reasoning LLM", why: "the VSS agent's reasoning model" },
    { text: "LLM base URL", why: "the VSS agent's reasoning model (a form label)" },
  ],
  "src/app/chat/page.tsx": [{ text: "LLM tool call timed out", why: "the VSS agent's reasoning model failing a tool call" }],
  "src/lib/gpu-allocation.ts": [
    { text: "check the LLM API key", why: "the VSS agent's reasoning model endpoint probe" },
    { text: '["LLM", env.get', why: "the VSS agent's reasoning model endpoint row" },
  ],
  "src/lib/incident-report.ts": [
    { text: "new Error(`LLM ${err.message}`)", why: "the VSS agent's model writing the incident report" },
    { text: "LLM returned an empty response", why: "the VSS agent's model writing the incident report" },
    { text: "LLM synthesis unavailable", why: "the VSS agent's model writing the incident report" },
  ],
  "src/lib/agent-config.ts": [{ text: "LLM endpoint lookup skipped", why: "the VSS agent's reasoning model" }],
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tsx?|json)$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });
}

/** Source with block comments (`/* … *\/`, JSX `{/* … *\/}`) and line comments blanked, lines kept. */
function stripComments(src: string): string[] {
  const noBlocks = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  return noBlocks.split("\n").map((line) => line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1"));
}

const LOG_LINE = /\b(log|logger|console|deps\.log)\.(info|warn|error|debug|log)\(|logLine\(/;
/** "LLM" that is not the LLM: an env/identifier name in SCREAMING_SNAKE, or vLLM. */
const NOT_THE_LLM = /\b[A-Z0-9]*_[A-Z0-9_]*LLM[A-Z0-9_]*\b|\b[A-Z0-9_]*LLM_[A-Z0-9_]*\b|vLLM/g;

function mentions(): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  for (const p of files(SRC)) {
    const file = relative(process.cwd(), p);
    stripComments(readFileSync(p, "utf8")).forEach((raw, i) => {
      if (LOG_LINE.test(raw)) return;
      if (!/LLM/.test(raw.replace(NOT_THE_LLM, ""))) return;
      out.push({ file, line: i + 1, text: raw.trim() });
    });
  }
  return out;
}

describe("no UI string under src/ mentions the LLM", () => {
  const found = mentions();

  it("every mention outside comments and log lines is an allowed one", () => {
    const stray = found.filter((m) => !(ALLOWED[m.file] ?? []).some((a) => m.text.includes(a.text)));
    expect(stray, "the console's UI must not mention the LLM — say 'VSS is not running.'").toEqual([]);
  });

  it("every allowed mention still exists (the list does not outlive its code)", () => {
    for (const [file, list] of Object.entries(ALLOWED)) {
      for (const a of list) {
        expect(found.some((m) => m.file === file && m.text.includes(a.text)), `${file}: ${a.text}`).toBe(true);
      }
    }
  });

  it("the scan sees a mention it should refuse", () => {
    const lines = stripComments('const a = "the box serves the LLM"; // the LLM\n/* LLM */ const b = LLM_BASE_URL;');
    expect(lines.map((l) => /LLM/.test(l.replace(NOT_THE_LLM, "")))).toEqual([true, false]);
  });
});
