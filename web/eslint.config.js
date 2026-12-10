// ESLint flat config for @autobrew/web: strict, type-aware TypeScript + React hooks rules,
// plus project security rules (no raw HTML injection, no eval-like APIs, no token storage).
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "dist-e2e/**",
      "dist-demo/**",
      "dist-local/**",
      "node_modules/**",
      "test-results/**",
      "playwright-report/**",
      "mock-public/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.node.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: "Never inject raw HTML: render text and let React escape it (CLAUDE.md §1.2).",
        },
        {
          selector: "MemberExpression[property.name=/^(innerHTML|outerHTML)$/]",
          message: "Raw HTML sinks are forbidden (strict CSP + Trusted Types).",
        },
        {
          selector: "CallExpression[callee.property.name='insertAdjacentHTML']",
          message: "Raw HTML sinks are forbidden (strict CSP + Trusted Types).",
        },
        {
          selector: "JSXAttribute[name.name='style']",
          message: "Use CSS classes; inline styles are incompatible with the strict CSP.",
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "sessionStorage",
          message:
            "Auth tokens must stay in memory (CLAUDE.md §1.3). Use src/lib/prefs.ts for UI prefs.",
        },
      ],
    },
  },
  {
    // Tests index into fixtures under `noUncheckedIndexedAccess`; a failed `!` there just
    // fails the test, so non-null assertions are acceptable in test code only.
    files: [
      "src/**/*.test.{ts,tsx}",
      "src/test/**",
      "e2e/**",
      "e2e-local/**",
      "server/**/*.test.ts",
    ],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
  {
    files: [
      "e2e/**",
      "e2e-local/**",
      "server/**",
      "vite.config.ts",
      "playwright.config.ts",
      "playwright.local.config.ts",
    ],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
);
