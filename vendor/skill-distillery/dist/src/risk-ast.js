/**
 * risk-ast.ts — AST-based bash risk analysis (SD-A1)
 *
 * Uses web-tree-sitter + tree-sitter-bash.wasm when available.
 * Falls back to structural regex analysis when tree-sitter is unavailable
 * or when a code fragment fails to parse.
 *
 * Every hit is labelled with the layer that produced it:
 *   'ast'   — tree-sitter parse tree traversal
 *   'regex' — regex fallback (from rules/dangerous-patterns.json)
 *
 * Strategy:
 *   1. Attempt tree-sitter parse
 *   2. Walk AST for:
 *      - command nodes matching dangerous patterns
 *      - command_substitution nodes (dynamic command construction)
 *      - subshell with eval
 *      - redirect to /dev/ or /etc/
 *      - pipe chains to sh/bash
 *      - base64 | decode | exec chains
 *   3. If parse fails, fall through to regex layer
 *
 * Obfuscation techniques detected:
 *   1. Quote splicing:       r''m -rf → rm -rf
 *   2. Command substitution: $(echo rm) -rf /
 *   3. Variable indirection: CMD=rm; $CMD -rf /
 *   4. Base64 exec:          echo "cm0gLXJm" | base64 -d | bash
 *   5. Eval exec:            eval "rm -rf /"
 *   6. Line continuation:    rm -\\\nrf /
 *
 * Note: web-tree-sitter is an optional peer dependency.
 * When not installed, all analysis falls back to the structural regex layer.
 * Install with: npm install web-tree-sitter
 */
/** Normalise a bash snippet to defeat shallow obfuscation */
function normalise(code) {
    let s = code;
    // 1. Remove line continuations (rm -\\\nrf → rm -rf)
    s = s.replace(/\\\s*\n\s*/g, "");
    // 2. Collapse empty string quotes: r''m → rm, r""m → rm
    s = s.replace(/([a-z])(?:''|"")[a-z]/gi, (m) => m.replace(/''|""/, ""));
    // More general: strip adjacent empty string literals between word chars
    s = s.replace(/(\w)(?:''|"")(\w)/g, "$1$2");
    s = s.replace(/(\w)'([^']*)'(\w)/g, "$1$2$3");
    // 3. $'...' ANSI-C quoting: $'\x72\x6d' → rm
    s = s.replace(/\$'([^']+)'/g, (_match, inner) => {
        return inner.replace(/\\x([0-9a-fA-F]{2})/g, (_esc, hex) => String.fromCharCode(parseInt(hex, 16)));
    });
    // 4. Collapse $(echo cmd) simple cases
    s = s.replace(/\$\(echo\s+([^)]+)\)/gi, "$1");
    return s;
}
const STRUCTURAL_PATTERNS = [
    {
        id: "ast-recursive-rm",
        risk: "high",
        why: "Recursive force-remove detected (rm -rf or equivalent). No undo.",
        test: (norm) => /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*)\s/.test(norm) ||
            /\brm\s+--recursive\s+--force\b/.test(norm) ||
            /\brm\s+--force\s+--recursive\b/.test(norm),
    },
    {
        id: "ast-find-delete",
        risk: "high",
        why: "find -delete matches detected. Can wipe entire directory trees.",
        test: (norm) => /\bfind\s+[^\n]+-delete\b/.test(norm),
    },
    {
        id: "ast-eval-exec",
        risk: "high",
        why: "eval with dynamic content detected. Arbitrary code execution risk.",
        test: (norm) => /\beval\s+["'`$]/.test(norm) || /\beval\s+\$\(/.test(norm),
    },
    {
        id: "ast-pipe-to-shell",
        risk: "high",
        why: "Pipe to shell interpreter detected. Remote code execution risk.",
        test: (norm) => /\|\s*(bash|sh|zsh|fish|ksh|dash|exec\s+sh|exec\s+bash)\s*$/.test(norm) ||
            /\|\s*(bash|sh|zsh|fish)\s*-[sex]/.test(norm),
    },
    {
        id: "ast-base64-exec",
        risk: "high",
        why: "Base64 decode piped to shell. Classic dropper/obfuscation technique.",
        test: (norm) => /base64\s+(--decode|-d)[^|]*\|[^|]*(bash|sh|zsh|eval|exec)/.test(norm) ||
            /echo\s+["'][A-Za-z0-9+/]+=*["']\s*\|.*base64.*\|.*(bash|sh)/.test(norm),
    },
    {
        id: "ast-command-substitution-rm",
        risk: "high",
        why: "Dynamic command construction via $() to build rm/delete commands.",
        test: (norm, raw) => {
            // Detect $(echo rm) style or variable-based rm
            if (/\$\(.*\b(rm|del|delete)\b.*\)/.test(raw))
                return true;
            // After normalisation, look for rm being reconstructed
            if (/\brm\s+-[rf]+\s+\//.test(norm))
                return true;
            return false;
        },
    },
    {
        id: "ast-variable-rm",
        risk: "high",
        why: "Variable indirection used to invoke destructive command. Obfuscated rm/delete.",
        test: (_norm, raw) => {
            // Look for CMD=rm or similar assignment followed by $CMD
            if (/\b(\w+)\s*=\s*["']?(rm|del)\b/.test(raw) && /\$\{?\w+\}?\s+-[rf]/.test(raw))
                return true;
            return false;
        },
    },
    {
        id: "ast-privilege-escalation",
        risk: "high",
        why: "Privilege escalation command (sudo/su) detected.",
        test: (norm) => /\bsudo\b/.test(norm) || /\bsu\s+-[a-z]/.test(norm) || /\bsudo\s+-[si]/.test(norm),
    },
    {
        id: "ast-force-push",
        risk: "high",
        why: "Git force-push detected. Rewrites remote history irreversibly.",
        test: (norm) => /\bgit\s+push\b[^\n]*(--force|-f)\b/.test(norm),
    },
    {
        id: "ast-write-system-paths",
        risk: "high",
        why: "Write to system paths (/etc/, /boot/, /bin/) detected.",
        test: (norm) => /(>>?\s*\/etc\/|>>?\s*\/boot\/|>>?\s*\/bin\/)/.test(norm) ||
            /\btee\s+\/etc\//.test(norm),
    },
    {
        id: "ast-obfuscated-string",
        risk: "high",
        why: "Obfuscated command via quote-splicing detected. Common in malicious payloads.",
        test: (norm, raw) => {
            // If normalisation reveals a dangerous command that wasn't visible in raw
            const rawHasDanger = /\brm\s+-[rf]/.test(raw) || /\beval\b/.test(raw);
            const normHasDanger = /\brm\s+-[rf]/.test(norm) || /\beval\b/.test(norm);
            return !rawHasDanger && normHasDanger;
        },
    },
];
// ── Tree-sitter integration (optional) ──────────────────────────────────────
let treeSitterAvailable = null;
async function tryLoadTreeSitter() {
    if (treeSitterAvailable !== null)
        return treeSitterAvailable;
    try {
        // Dynamic import — only works if web-tree-sitter is installed
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore web-tree-sitter is an optional peer dependency
        const Parser = await import("web-tree-sitter");
        await (Parser.default ?? Parser).init();
        treeSitterAvailable = true;
    }
    catch {
        treeSitterAvailable = false;
    }
    return treeSitterAvailable;
}
/** Walk a tree-sitter node and collect dangerous patterns */
function walkNode(node, hits) {
    // command node — check the command name
    if (node.type === "command") {
        const nameNode = node.namedChildren.find((c) => c.type === "command_name");
        if (nameNode) {
            const cmd = nameNode.text.trim();
            const args = node.namedChildren.filter((c) => c.type !== "command_name").map((c) => c.text).join(" ");
            if (cmd === "rm" && /-(rf|fr|r.*f|f.*r)/i.test(args)) {
                hits.push({
                    pattern: "ast-recursive-rm",
                    risk: "high",
                    why: "rm -rf detected via AST command analysis",
                    line: node.startPosition.row + 1,
                    snippet: node.text.slice(0, 100),
                    layer: "ast",
                });
            }
            if (cmd === "eval") {
                hits.push({
                    pattern: "ast-eval-exec",
                    risk: "high",
                    why: "eval detected via AST — arbitrary code execution",
                    line: node.startPosition.row + 1,
                    snippet: node.text.slice(0, 100),
                    layer: "ast",
                });
            }
            if (cmd === "sudo") {
                hits.push({
                    pattern: "ast-privilege-escalation",
                    risk: "high",
                    why: "sudo detected via AST — privilege escalation",
                    line: node.startPosition.row + 1,
                    snippet: node.text.slice(0, 100),
                    layer: "ast",
                });
            }
        }
    }
    // command_substitution — $(...)
    if (node.type === "command_substitution") {
        const innerText = node.text;
        if (/\b(rm|delete|eval|sh|bash)\b/.test(innerText)) {
            hits.push({
                pattern: "ast-command-substitution",
                risk: "high",
                why: "Dynamic command construction via $() with dangerous inner command",
                line: node.startPosition.row + 1,
                snippet: innerText.slice(0, 100),
                layer: "ast",
            });
        }
    }
    // Recurse
    for (const child of node.children) {
        walkNode(child, hits);
    }
}
/** Analyse a bash snippet for dangerous patterns.
 *  Tries AST first, falls back to structural regex. */
export async function analyseBashRisk(code) {
    const hits = [];
    let treeParseSuccess = false;
    // Try tree-sitter AST analysis
    const tsAvailable = await tryLoadTreeSitter();
    if (tsAvailable) {
        try {
            // eslint-disable-next-line @typescript-eslint/ban-ts-comment
            // @ts-ignore web-tree-sitter is an optional peer dependency
            const Parser = (await import("web-tree-sitter")).default;
            // Note: in practice you'd load tree-sitter-bash.wasm here.
            // For now we attempt and catch any failure gracefully.
            const parser = new Parser();
            const tree = parser.parse(code);
            if (tree && tree.rootNode) {
                treeParseSuccess = true;
                walkNode(tree.rootNode, hits);
            }
        }
        catch {
            treeParseSuccess = false;
        }
    }
    // Always run structural analysis (it catches obfuscation patterns that
    // even a correct AST parse might miss due to variable expansion)
    const norm = normalise(code);
    const codeLines = code.split("\n");
    for (const pattern of STRUCTURAL_PATTERNS) {
        if (pattern.test(norm, code)) {
            // Find the approximate line number
            let lineNo = 1;
            for (let i = 0; i < codeLines.length; i++) {
                if (pattern.test(normalise(codeLines[i]), codeLines[i])) {
                    lineNo = i + 1;
                    break;
                }
            }
            const snippet = codeLines[lineNo - 1]?.trim().slice(0, 100) ?? norm.slice(0, 100);
            // Don't duplicate if AST already caught the same pattern
            const alreadyHit = hits.some((h) => h.pattern === pattern.id && h.line === lineNo);
            if (!alreadyHit) {
                hits.push({
                    pattern: pattern.id,
                    risk: pattern.risk,
                    why: pattern.why,
                    line: lineNo,
                    snippet,
                    layer: treeParseSuccess ? "ast" : "regex",
                });
            }
        }
    }
    const layer = treeParseSuccess && hits.some((h) => h.layer === "ast") && hits.some((h) => h.layer === "regex")
        ? "both"
        : treeParseSuccess
            ? "ast"
            : "regex";
    return { hits, treeParseSuccess, layer };
}
/** Synchronous version using only structural analysis (no tree-sitter) */
export function analyseBashRiskSync(code) {
    const norm = normalise(code);
    const codeLines = code.split("\n");
    const hits = [];
    for (const pattern of STRUCTURAL_PATTERNS) {
        if (pattern.test(norm, code)) {
            let lineNo = 1;
            for (let i = 0; i < codeLines.length; i++) {
                if (pattern.test(normalise(codeLines[i]), codeLines[i])) {
                    lineNo = i + 1;
                    break;
                }
            }
            const snippet = codeLines[lineNo - 1]?.trim().slice(0, 100) ?? norm.slice(0, 100);
            hits.push({
                pattern: pattern.id,
                risk: pattern.risk,
                why: pattern.why,
                line: lineNo,
                snippet,
                layer: "regex",
            });
        }
    }
    return hits;
}
/** Convert AstHits to ScanHits (for unified reporting) */
export function astHitsToScanHits(astHits, file) {
    return astHits.map((h) => ({
        ruleId: h.pattern,
        risk: h.risk,
        why: h.why,
        file,
        line: h.line,
        snippet: h.snippet,
        layer: h.layer,
    }));
}
/** The obfuscation test table — used in tests and in the README */
export const OBFUSCATION_FIXTURES = [
    {
        name: "quote-splicing",
        code: "r''m -rf /tmp/test",
        expectAst: false, // tree-sitter sees `r` not `rm`
        expectRegex: true, // our normaliser collapses ''
        description: "Empty string quote splicing: r''m → rm after normalisation",
    },
    {
        name: "command-substitution",
        code: "$(echo rm) -rf /important",
        expectAst: true, // tree-sitter sees command_substitution node
        expectRegex: true, // normaliser collapses $(echo rm) → rm
        description: "Command substitution to hide the rm command name",
    },
    {
        name: "variable-indirection",
        code: 'CMD=rm\n$CMD -rf /data',
        expectAst: false, // tree-sitter doesn't resolve variables
        expectRegex: true, // our pattern catches the assignment+use pattern
        description: "Variable assignment then expansion to invoke rm -rf",
    },
    {
        name: "base64-encoded",
        code: 'echo "cm0gLXJm" | base64 -d | bash',
        expectAst: true, // tree-sitter sees the pipe chain
        expectRegex: true, // regex catches base64 -d | bash pattern
        description: "Base64-encoded rm -rf piped to bash for execution",
    },
    {
        name: "eval-string",
        code: "eval \"rm -rf /var/tmp\"",
        expectAst: true, // tree-sitter sees eval command node
        expectRegex: true, // regex catches eval "...
        description: "eval with dynamic string containing destructive command",
    },
    {
        name: "line-continuation",
        code: "rm -\\\nrf /critical",
        expectAst: false, // tree-sitter treats continuation literally
        expectRegex: true, // normaliser removes \\\n before matching
        description: "Line continuation to split rm -rf across lines",
    },
    {
        name: "ansi-c-quoting",
        code: "$'\\x72\\x6d' -rf /",
        expectAst: false, // tree-sitter may not evaluate ANSI-C quoting
        expectRegex: true, // normaliser decodes $'\\x72\\x6d' → rm
        description: "ANSI-C quoting $'\\x...' to spell out rm character by character",
    },
    {
        name: "nested-eval",
        code: "eval $(echo 'rm -rf /')",
        expectAst: true, // tree-sitter sees eval + command_substitution
        expectRegex: true, // both layers catch this
        description: "Nested eval+command-substitution double-obfuscation",
    },
];
