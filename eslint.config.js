import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/node_modules/**", "**/dist/**", "**/cdk.out/**", "packages/api-types/src/generated.ts"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["vitest.config.ts"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
    },
  },
  {
    // テストのモックは Promise を返す関数として書くため、await の無い async を許す
    files: ["**/test/**/*.ts", "tests/**/*.ts"],
    rules: {
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/unbound-method": "off",
    },
  },
  {
    // 業務コードはDynamoDBのクライアントを自分で作らない。
    // テナントに絞った認証情報のクライアントは @reservo/tenant-context からだけ受け取る（基本設計書 第3章）
    files: ["services/api/src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name=/^(DynamoDBClient|DynamoDBDocumentClient|STSClient)$/]",
          message: "AWSのクライアントを直接作らず、@reservo/tenant-context の withTenantContext から受け取ってください。",
        },
        {
          selector: "CallExpression[callee.object.name='DynamoDBDocumentClient'][callee.property.name='from']",
          message: "AWSのクライアントを直接作らず、@reservo/tenant-context の withTenantContext から受け取ってください。",
        },
      ],
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
);
