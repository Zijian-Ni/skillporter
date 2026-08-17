/**
 * lint.ts — agentskills.io conformance checker + quality scorer
 *
 * Checks:
 *   1. Required fields present (name, description) — per agentskills.io spec
 *   2. name is lowercase-kebab-case, 1-64 chars, no consecutive hyphens
 *   3. description is non-empty, max 1024 chars
 *   4. SKILL.md is ≤500 lines
 *   5. metadata.triggers (our extension) is non-empty when present
 *   6. Code blocks have a language tag
 *   7. license field is reasonable (no more than 100 chars)
 *   8. compatibility field is ≤500 chars if present
 *   9. Our extension fields (risk, confidence) use x-prefixed or metadata namespace
 *
 * Score: 0-100, penalties for each issue.
 */
import { readFileSync, existsSync } from "fs";
/** Minimal YAML frontmatter parser (handles string/list/map values) */
export function parseFrontmatter(content) {
    const lines = content.split("\n");
    const lineCount = lines.length;
    if (!lines[0]?.trim().startsWith("---")) {
        return { fm: {}, body: content, lineCount };
    }
    let endIdx = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
            endIdx = i;
            break;
        }
    }
    if (endIdx === -1) {
        return { fm: {}, body: content, lineCount };
    }
    const fmLines = lines.slice(1, endIdx);
    const body = lines.slice(endIdx + 1).join("\n");
    const fm = {};
    let i = 0;
    while (i < fmLines.length) {
        const line = fmLines[i];
        const topMatch = line.match(/^([a-zA-Z_\-][a-zA-Z0-9_\-]*):\s*(.*)/);
        if (!topMatch) {
            i++;
            continue;
        }
        const key = topMatch[1];
        const rest = topMatch[2].trim();
        if (rest === "" || rest === "|" || rest === ">") {
            // Check for list values (next lines start with "  -")
            const listValues = [];
            let j = i + 1;
            while (j < fmLines.length && (fmLines[j].startsWith("  - ") || fmLines[j].startsWith("  -\t"))) {
                const val = fmLines[j].replace(/^\s+-\s+/, "").replace(/^["']|["']$/g, "");
                listValues.push(val);
                j++;
            }
            // Check for map values (next lines start with "  key: value")
            const mapValues = {};
            let k = i + 1;
            while (k < fmLines.length && fmLines[k].match(/^\s{2,}[a-zA-Z_\-][a-zA-Z0-9_\-]*:\s*.+/)) {
                const mapMatch = fmLines[k].match(/^\s+([a-zA-Z_\-][a-zA-Z0-9_\-]*):\s*(.*)/);
                if (mapMatch) {
                    mapValues[mapMatch[1]] = mapMatch[2].replace(/^["']|["']$/g, "");
                }
                k++;
            }
            if (listValues.length > 0) {
                fm[key] = listValues;
                i = j;
            }
            else if (Object.keys(mapValues).length > 0) {
                fm[key] = mapValues;
                i = k;
            }
            else {
                fm[key] = "";
                i++;
            }
        }
        else {
            // Single-line value — strip quotes
            const val = rest.replace(/^["']|["']$/g, "");
            fm[key] = val;
            i++;
        }
    }
    return { fm, body, lineCount };
}
/**
 * Code-block language tags are a readability nicety, NOT a spec requirement.
 *
 * This used to raise one warning per untagged block, which scored Anthropic's
 * own published skills at 5/100 — a linter that fails the reference
 * implementation is measuring its author's taste, not conformance. It is now a
 * single informational finding covering all occurrences.
 */
function checkCodeBlockLanguages(body) {
    const lines = body.split("\n");
    const untagged = [];
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^```(\S*)/);
        if (!m)
            continue;
        if (!inFence) {
            inFence = true;
            if (m[1] === "")
                untagged.push(i + 1);
        }
        else {
            inFence = false;
        }
    }
    if (!untagged.length)
        return [];
    const shown = untagged.slice(0, 5).join(", ");
    const more = untagged.length > 5 ? ` (+${untagged.length - 5} more)` : "";
    return [{
            field: "body",
            message: `${untagged.length} code block(s) have no language tag — line ${shown}${more}. Optional, but it helps syntax highlighting.`,
            severity: "info",
        }];
}
/** Main lint function */
export function lintSkill(filePath) {
    if (!existsSync(filePath)) {
        return {
            file: filePath,
            score: 0,
            issues: [{ message: `File not found: ${filePath}`, severity: "error" }],
            passed: false,
        };
    }
    const content = readFileSync(filePath, "utf8");
    const { fm, body, lineCount } = parseFrontmatter(content);
    const issues = [];
    // --- Required fields ---
    if (!fm.name || typeof fm.name !== "string" || !fm.name.trim()) {
        issues.push({ field: "name", message: "Required field 'name' is missing or empty", severity: "error" });
    }
    else {
        // agentskills.io name constraints
        const name = fm.name.trim();
        if (name.length > 64) {
            issues.push({ field: "name", message: `name exceeds 64 characters (${name.length})`, severity: "error" });
        }
        if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(name) && !/^[a-z0-9]$/.test(name)) {
            issues.push({
                field: "name",
                message: `name '${name}' must be lowercase-kebab-case (a-z, 0-9, hyphens only, no consecutive hyphens, no leading/trailing hyphens)`,
                severity: "error",
            });
        }
        if (/--/.test(name)) {
            issues.push({ field: "name", message: `name '${name}' contains consecutive hyphens`, severity: "error" });
        }
        if (name.startsWith("-") || name.endsWith("-")) {
            issues.push({ field: "name", message: `name '${name}' starts or ends with a hyphen`, severity: "error" });
        }
        if (!/^[a-z]/.test(name)) {
            issues.push({ field: "name", message: `name '${name}' should start with a lowercase letter`, severity: "warning" });
        }
    }
    if (!fm.description || typeof fm.description !== "string" || !fm.description.trim()) {
        issues.push({ field: "description", message: "Required field 'description' is missing or empty", severity: "error" });
    }
    else {
        const desc = fm.description.trim();
        if (desc.length > 1024) {
            issues.push({ field: "description", message: `description exceeds 1024 characters (${desc.length})`, severity: "error" });
        }
        // Should be a single meaningful sentence (not just "a skill")
        if (desc.length < 10) {
            issues.push({ field: "description", message: "description is too short — it should describe what the skill does and when to use it", severity: "warning" });
        }
        // Warn if multiple sentences (not required, just best practice per spec)
        const sentenceCount = (desc.match(/[.!?]\s/g) ?? []).length;
        if (sentenceCount > 3) {
            issues.push({
                field: "description",
                message: "description has many sentences — consider keeping it to 1-2 sentences with keywords for triggering",
                severity: "info",
            });
        }
    }
    // --- Optional field checks ---
    if (fm.license && typeof fm.license === "string" && fm.license.length > 100) {
        issues.push({ field: "license", message: "license field is long — consider a short SPDX identifier or filename", severity: "info" });
    }
    if (fm.compatibility && typeof fm.compatibility === "string") {
        if (fm.compatibility.length > 500) {
            issues.push({ field: "compatibility", message: `compatibility exceeds 500 characters (${fm.compatibility.length})`, severity: "error" });
        }
    }
    // --- Line count ---
    if (lineCount > 500) {
        issues.push({
            field: "body",
            message: `SKILL.md has ${lineCount} lines — keep it under 500 lines; move detailed reference material to references/ subdirectory`,
            severity: "warning",
        });
    }
    // --- Our extensions placement ---
    // If they exist as top-level fields (not under metadata: or x-prefix), that's OK but note it
    // We allow them for backward compatibility but prefer metadata: namespace
    const ourExtensions = ["risk", "triggers", "tags", "confidence", "generated_by",
        "verify", "verify_last_run", "verify_status", "verify_exit_code", "verify_duration_ms"];
    const topLevelExtensions = ourExtensions.filter((k) => fm[k] !== undefined);
    if (topLevelExtensions.length > 0) {
        issues.push({
            message: `Extension fields [${topLevelExtensions.join(", ")}] are at top-level — prefer 'metadata:' namespace for agentskills.io interop`,
            severity: "info",
        });
    }
    // --- Triggers (OUR extension, deliberately not a spec field) ---
    // The agentskills.io specification requires only `name` and `description`.
    // Missing triggers must therefore never be scored as a conformance defect;
    // it is a suggestion, and only a mild one.
    const triggers = fm.triggers ?? fm.metadata?.triggers;
    if (!triggers || (Array.isArray(triggers) && triggers.length === 0)) {
        issues.push({
            field: "triggers",
            message: "No 'triggers' listed. Not required by the spec — the description is what drives triggering — but explicit phrases can help some clients.",
            severity: "info",
        });
    }
    // --- Code block language tags ---
    issues.push(...checkCodeBlockLanguages(body));
    // --- Score calculation ---
    // Start at 100, deduct for each issue
    let score = 100;
    for (const issue of issues) {
        if (issue.severity === "error")
            score -= 20;
        else if (issue.severity === "warning")
            score -= 5;
        else if (issue.severity === "info")
            score -= 1;
    }
    score = Math.max(0, Math.min(100, score));
    const hasErrors = issues.some((i) => i.severity === "error");
    return {
        file: filePath,
        score,
        issues,
        passed: !hasErrors,
    };
}
export function formatLintResult(result) {
    const lines = [];
    const RED = "\x1b[31m";
    const YELLOW = "\x1b[33m";
    const BLUE = "\x1b[34m";
    const GREEN = "\x1b[32m";
    const RESET = "\x1b[0m";
    const scoreColor = result.score >= 80 ? GREEN : result.score >= 60 ? YELLOW : RED;
    lines.push(`${scoreColor}Quality Score: ${result.score}/100${RESET}  ${result.passed ? "✅ PASS" : "❌ FAIL"}`);
    lines.push(`File: ${result.file}`);
    if (result.issues.length === 0) {
        lines.push("No issues found.");
        return lines.join("\n");
    }
    lines.push(`\nIssues (${result.issues.length}):`);
    for (const issue of result.issues) {
        const icon = issue.severity === "error" ? `${RED}✖${RESET}` : issue.severity === "warning" ? `${YELLOW}⚠${RESET}` : `${BLUE}ℹ${RESET}`;
        const field = issue.field ? `[${issue.field}] ` : "";
        lines.push(`  ${icon} ${field}${issue.message}`);
    }
    return lines.join("\n");
}
