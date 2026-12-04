import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      ".cache/**",
      ".centerify/**",
      "artifacts/**",
      ".agents/**",
      ".claude/**",
      ".cursor/**",
      ".devin/**",
      ".codex/**",
      "migrations/**",
      "src/prisma/**",
    ],
  },
  { files: ["**/*.{ts,tsx,mjs}"], ...js.configs.recommended },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mjs}"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  { files: ["tests/**"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
];
