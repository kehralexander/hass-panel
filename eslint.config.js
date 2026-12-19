import js from '@eslint/js';
import globals from 'globals';

const gjsGlobals = {
    global: 'readonly',
    log: 'readonly',
    logError: 'readonly',
    print: 'readonly',
    printerr: 'readonly',
    imports: 'readonly',
    ARGV: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
    console: 'readonly',
};

export default [
    {ignores: ['node_modules/', 'tests/headless/out/', 'public/', 'dist/']},
    js.configs.recommended,
    {
        files: ['extension/**/*.js', 'tests/headless/**/*.js'],
        languageOptions: {ecmaVersion: 2024, sourceType: 'module', globals: gjsGlobals},
        rules: {
            'no-unused-vars': ['error', {argsIgnorePattern: '^_', caughtErrors: 'none'}],
            'no-empty': ['error', {allowEmptyCatch: true}],
            'prefer-const': 'error',
            'no-var': 'error',
            eqeqeq: ['error', 'smart'],
        },
    },
    {
        files: ['tests/unit/**/*.mjs', 'eslint.config.js'],
        languageOptions: {ecmaVersion: 2024, sourceType: 'module', globals: globals.node},
    },
];
