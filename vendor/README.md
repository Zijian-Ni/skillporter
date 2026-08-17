# Vendored code

`skill-distillery/` contains the compiled scanner, the bash risk normaliser and
the dangerous-pattern rule table from
[skill-distillery](https://github.com/Zijian-Ni/skill-distillery).

It is vendored rather than depended on for two reasons:

1. Skillporter must have zero runtime dependencies. A tool whose entire job is
   deciding what is safe to install is much easier to trust when there is
   nothing else in the tree.
2. Writing a second, weaker scanner would be worse than reusing the real one.

To update: copy `dist/src/{scan,lint,risk-ast,types}.js` and
`rules/dangerous-patterns.json` from the upstream repository, keeping the same
relative layout — `scan.js` resolves the rules file at `../../rules/`.

Upstream is MIT, same as this project.
