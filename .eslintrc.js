'use strict'

/**
 * ESLint 8 config for the shipped CommonJS in lib/.
 *
 * Deliberately pragmatic: no stylistic/formatting rules (the codebase is
 * compiled-style JS and a mass reformat would bury real changes), only
 * rules that catch likely bugs. Error-level rules are the ones with zero
 * current violations; known intentional patterns are warnings so they stay
 * visible without blocking CI:
 *   - no-dupe-keys: keys re-asserted after a spread in messages.js
 *     (the post-spread value intentionally wins over caller input)
 *   - no-eval: eval("import(...)") loads ESM-only optional peers from CJS
 *   - no-promise-executor-return: `new Promise(r => setTimeout(r, ms))`
 *   - no-constant-binary-expression: `"AC" || asciiDecode(...)` marker
 *   - no-fallthrough: grouped empty switch cases in history.js
 *   - no-unused-vars: leftover compiled-TS imports/variables
 *
 * noInlineConfig is on because lib/ carries TypeScript-era
 * `eslint-disable-next-line @typescript-eslint/...` comments and that
 * plugin is not installed; without this, ESLint errors on the unknown
 * rule names. Inline disables therefore have no effect — fix the code or
 * adjust this config instead. Remove noInlineConfig if
 * @typescript-eslint/eslint-plugin is ever added.
 */
module.exports = {
    root: true,
    noInlineConfig: true,
    env: {
        node: true,
        es2022: true
    },
    parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'script'
    },
    globals: {
        // Detected at runtime for bun:sqlite (use-sqlite-auth-state.js)
        Bun: 'readonly',
        // Debug helpers installed on global by lib/Defaults/index.js
        fd: 'readonly',
        clfd: 'readonly',
        cl: 'readonly'
    },
    ignorePatterns: ['node_modules/', 'WAProto/'],
    rules: {
        // Real-error rules: must stay at zero
        'no-undef': 'error',
        'no-redeclare': 'error',
        'no-dupe-args': 'error',
        'no-dupe-else-if': 'error',
        'no-dupe-class-members': 'error',
        'no-duplicate-case': 'error',
        'no-unreachable': 'error',
        'no-unreachable-loop': 'error',
        'no-constant-condition': ['error', { checkLoops: false }],
        'no-unsafe-finally': 'error',
        'no-async-promise-executor': 'error',
        'no-unsafe-optional-chaining': 'error',
        'no-unsafe-negation': 'error',
        'use-isnan': 'error',
        'valid-typeof': 'error',
        'no-self-assign': 'error',
        'no-self-compare': 'error',
        'getter-return': 'error',
        'no-setter-return': 'error',
        'no-cond-assign': ['error', 'except-parens'],
        'no-irregular-whitespace': 'error',
        'no-loss-of-precision': 'error',
        'no-new-native-nonconstructor': 'error',
        'no-obj-calls': 'error',
        'no-compare-neg-zero': 'error',
        'no-ex-assign': 'error',
        'no-func-assign': 'error',
        'no-global-assign': 'error',
        'no-import-assign': 'error',
        'no-invalid-regexp': 'error',
        'no-shadow-restricted-names': 'error',
        'no-caller': 'error',
        'no-implied-eval': 'error',
        'no-with': 'error',

        // Known intentional patterns / cleanup backlog: visible, not blocking
        'no-unused-vars': ['warn', { args: 'none', ignoreRestSiblings: true, caughtErrors: 'none' }],
        'no-dupe-keys': 'warn',
        'no-fallthrough': 'warn',
        'no-eval': 'warn',
        'no-promise-executor-return': 'warn',
        'no-constant-binary-expression': 'warn',
        'no-empty': ['warn', { allowEmptyCatch: true }],
        'no-extra-boolean-cast': 'warn',
        'no-sparse-arrays': 'warn',
        'no-prototype-builtins': 'warn',
        'no-control-regex': 'warn',
        'no-misleading-character-class': 'warn',
        'no-regex-spaces': 'warn',
        'no-unexpected-multiline': 'warn',
        'no-useless-catch': 'warn',
        'no-useless-escape': 'warn',
        'array-callback-return': ['warn', { allowImplicit: true }],
        'block-scoped-var': 'warn',
        'eqeqeq': ['warn', 'smart'],
        'no-new-func': 'warn',
        'no-return-assign': 'warn',
        'no-throw-literal': 'warn',
        'radix': 'warn'
    }
}
