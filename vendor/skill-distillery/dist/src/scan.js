/**
 * scan.ts — security scanner for SKILL.md files
 *
 * Loads rules from rules/dangerous-patterns.json and scans all code blocks
 * and verify fields in one or more SKILL.md files.
 *
 * Exit codes:
 *   0  — no hits
 *   1  — medium-risk hits only
 *   2  — at least one high-risk hit (suitable for CI fail gates)
 */
import { readFileSync, existsSync, statSync, readdirSync } from "fs";
import { analyseBashRiskSync, astHitsToScanHits } from "./risk-ast.js";
import { join, resolve, relative, dirname } from "path";
import { fileURLToPath } from "url";
const __dirname = dirname(fileURLToPath(import.meta.url));
// Path relative to this compiled file (dist/src/scan.js → ../../rules/)
const RULES_PATH = join(__dirname, "../../rules/dangerous-patterns.json");
let _rules = null;
export function loadRules(rulesPath) {
    if (_rules && !rulesPath)
        return _rules;
    const path = rulesPath ?? RULES_PATH;
    if (!existsSync(path)) {
        throw new Error(`Rules file not found: ${path}`);
    }
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.rules)) {
        throw new Error("Rules file must have a 'rules' array");
    }
    // Validate each rule
    for (const rule of parsed.rules) {
        if (!rule.id || typeof rule.id !== "string")
            throw new Error(`Rule missing 'id': ${JSON.stringify(rule)}`);
        if (!rule.re || typeof rule.re !== "string")
            throw new Error(`Rule ${rule.id} missing 're'`);
        if (!["high", "medium", "low"].includes(rule.risk))
            throw new Error(`Rule ${rule.id} has invalid risk: ${rule.risk}`);
        if (!rule.why || typeof rule.why !== "string")
            throw new Error(`Rule ${rule.id} missing 'why'`);
        // Validate regex compiles
        try {
            new RegExp(rule.re, rule.reFlags ?? "");
        }
        catch (e) {
            throw new Error(`Rule ${rule.id} has invalid regex '${rule.re}': ${e.message}`);
        }
    }
    if (!rulesPath)
        _rules = parsed.rules;
    return parsed.rules;
}
/** Extract code blocks and verify field values from a SKILL.md */
export function extractScanTargets(content) {
    const targets = [];
    const lines = content.split("\n");
    let inFrontmatter = false;
    let frontmatterDone = false;
    let inCodeBlock = false;
    let codeStart = 0;
    let codeBuffer = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Handle frontmatter
        if (!frontmatterDone) {
            if (i === 0 && line.trim() === "---") {
                inFrontmatter = true;
                continue;
            }
            if (inFrontmatter && line.trim() === "---") {
                frontmatterDone = true;
                inFrontmatter = false;
                continue;
            }
            if (inFrontmatter) {
                // Scan verify field
                const verifyMatch = line.match(/^verify:\s*["']?(.+?)["']?\s*$/);
                if (verifyMatch) {
                    targets.push({ text: verifyMatch[1].trim(), startLine: i + 1 });
                }
                // Scan allowed-tools field
                const toolsMatch = line.match(/^allowed-tools:\s*(.+)$/);
                if (toolsMatch) {
                    targets.push({ text: toolsMatch[1].trim(), startLine: i + 1 });
                }
                // Scan metadata.verify
                const metaVerify = line.match(/^\s+verify:\s*["']?(.+?)["']?\s*$/);
                if (metaVerify) {
                    targets.push({ text: metaVerify[1].trim(), startLine: i + 1 });
                }
                continue;
            }
        }
        // Handle code blocks in body
        if (line.startsWith("```")) {
            if (!inCodeBlock) {
                inCodeBlock = true;
                codeStart = i + 1;
                codeBuffer = [];
            }
            else {
                inCodeBlock = false;
                if (codeBuffer.length > 0) {
                    targets.push({ text: codeBuffer.join("\n"), startLine: codeStart + 1 });
                }
                codeBuffer = [];
            }
            continue;
        }
        if (inCodeBlock) {
            codeBuffer.push(line);
        }
    }
    return targets;
}
/** Scan a single piece of text for all matching rules */
export function scanText(text, file, startLine, rules) {
    const hits = [];
    const textLines = text.split("\n");
    for (const rule of rules) {
        const regex = new RegExp(rule.re, (rule.reFlags ?? "") + "g");
        let match;
        // Try line-by-line first to get accurate line numbers
        for (let li = 0; li < textLines.length; li++) {
            const lineRe = new RegExp(rule.re, rule.reFlags ?? "");
            if (lineRe.test(textLines[li])) {
                const snippet = textLines[li].trim().slice(0, 120);
                hits.push({
                    ruleId: rule.id,
                    risk: rule.risk,
                    why: rule.why,
                    file,
                    line: startLine + li,
                    snippet,
                    layer: "regex",
                });
                break; // one hit per rule per code block
            }
        }
    }
    return hits;
}
/** Scan a single SKILL.md file */
export function scanFile(filePath, rules) {
    const content = readFileSync(filePath, "utf8");
    const targets = extractScanTargets(content);
    const hits = [];
    for (const target of targets) {
        const blockHits = scanText(target.text, filePath, target.startLine, rules);
        hits.push(...blockHits);
        // The rule table alone is defeated by obfuscation: `r''m -rf /`,
        // `$(echo rm) -rf /`, `CMD=rm; $CMD -rf /` and line continuations all read
        // as innocent text to a plain regex. analyseBashRiskSync normalises the
        // script first, so run it over every block too and merge the results.
        //
        // This layer existed but was only wired into `verify`, which meant `scan`
        // — the command whose entire job is catching hostile skills — missed four
        // of the eight techniques in our own fixture set.
        try {
            const astHits = astHitsToScanHits(analyseBashRiskSync(target.text), filePath);
            for (const h of astHits) {
                hits.push({ ...h, line: target.startLine + Math.max(0, h.line - 1) });
            }
        }
        catch {
            // A failure in the normaliser must never take down the scan; the regex
            // layer has already produced its findings.
        }
    }
    // De-duplicate: both layers legitimately flag the same command, and showing
    // one finding twice makes the report look unreliable.
    const seen = new Set();
    return hits.filter((h) => {
        const key = `${h.ruleId}|${h.file}|${h.line}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
}
/** Collect all SKILL.md files from a path (file or dir) */
export function collectSkillFiles(pathArg) {
    const abs = resolve(pathArg);
    if (!existsSync(abs))
        throw new Error(`Path not found: ${abs}`);
    const stat = statSync(abs);
    if (stat.isFile())
        return [abs];
    // Directory: find all SKILL.md recursively
    const results = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith(".") || entry.name === "node_modules")
                continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory())
                walk(full);
            else if (entry.name === "SKILL.md" || entry.name.endsWith("-SKILL.md")) {
                results.push(full);
            }
        }
    };
    walk(abs);
    return results;
}
/** Run the full scan pipeline */
export function runScan(targetPath, opts = {}) {
    const rules = loadRules(opts.rulesPath);
    const files = collectSkillFiles(targetPath);
    const allHits = [];
    for (const f of files) {
        allHits.push(...scanFile(f, rules));
    }
    const highCount = allHits.filter((h) => h.risk === "high").length;
    const mediumCount = allHits.filter((h) => h.risk === "medium").length;
    const lowCount = allHits.filter((h) => h.risk === "low").length;
    return {
        files,
        hits: allHits,
        highCount,
        mediumCount,
        lowCount,
        clean: allHits.length === 0,
    };
}
/** Format scan results as text */
export function formatScanText(result, cwd = process.cwd()) {
    const lines = [];
    if (result.clean) {
        lines.push(`✅ No dangerous patterns found in ${result.files.length} file(s).`);
        return lines.join("\n");
    }
    lines.push(`🔍 Scan Results — ${result.hits.length} hit(s) in ${result.files.length} file(s)\n`);
    const RED = "\x1b[31m";
    const YELLOW = "\x1b[33m";
    const BLUE = "\x1b[34m";
    const RESET = "\x1b[0m";
    for (const hit of result.hits) {
        const rel = relative(cwd, hit.file);
        const riskColor = hit.risk === "high" ? RED : hit.risk === "medium" ? YELLOW : BLUE;
        lines.push(`${riskColor}[${hit.risk.toUpperCase()}]${RESET} ${hit.ruleId}`);
        lines.push(`  File:    ${rel}:${hit.line}`);
        lines.push(`  Snippet: ${hit.snippet}`);
        lines.push(`  Why:     ${hit.why}`);
        lines.push(`  Layer:   ${hit.layer}`);
        lines.push("");
    }
    lines.push(`Summary: ${result.highCount} high / ${result.mediumCount} medium / ${result.lowCount} low`);
    if (result.highCount > 0) {
        lines.push(`${RED}⛔ HIGH-RISK patterns detected — exit code 2${RESET}`);
    }
    return lines.join("\n");
}
/** Format scan results as SARIF 2.1.0 */
export function formatScanSarif(result) {
    const rulesMap = new Map();
    // We only have what we hit, so reconstruct rule entries from hits
    for (const hit of result.hits) {
        if (!rulesMap.has(hit.ruleId)) {
            rulesMap.set(hit.ruleId, {
                id: hit.ruleId,
                re: "",
                risk: hit.risk,
                why: hit.why,
            });
        }
    }
    const sarifRules = [...rulesMap.values()].map((r) => ({
        id: r.id,
        name: r.id.replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
        shortDescription: { text: r.why },
        helpUri: "https://github.com/Zijian-Ni/skill-distillery/blob/main/rules/dangerous-patterns.json",
        properties: { risk: r.risk },
    }));
    const sarifResults = result.hits.map((hit) => ({
        ruleId: hit.ruleId,
        level: hit.risk === "high" ? "error" : hit.risk === "medium" ? "warning" : "note",
        message: { text: `${hit.why} (snippet: ${hit.snippet})` },
        locations: [
            {
                physicalLocation: {
                    artifactLocation: { uri: hit.file },
                    region: { startLine: hit.line },
                },
            },
        ],
    }));
    const sarif = {
        version: "2.1.0",
        $schema: "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
        runs: [
            {
                tool: {
                    driver: {
                        name: "skill-distillery",
                        version: "0.2.0",
                        rules: sarifRules,
                    },
                },
                results: sarifResults,
            },
        ],
    };
    return JSON.stringify(sarif, null, 2);
}
