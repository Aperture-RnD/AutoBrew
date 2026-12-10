/**
 * Third-party resources used by the web app and the wider project (requirement §11).
 * `npmPackage` entries are checked by `references.test.ts` against web/package.json, so a
 * new dependency can't ship without being listed here.
 */
export interface Reference {
  readonly name: string;
  /** Public link; omitted for in-repo packages. */
  readonly url?: string;
  readonly use: string;
  /** npm package name, when this entry is a web dependency. */
  readonly npmPackage?: string;
}

export interface ReferenceGroup {
  readonly title: string;
  readonly items: readonly Reference[];
}

export const REFERENCES: readonly ReferenceGroup[] = [
  {
    title: "Web application libraries",
    items: [
      {
        name: "React",
        url: "https://react.dev/",
        use: "User interface components.",
        npmPackage: "react",
      },
      {
        name: "React DOM",
        url: "https://react.dev/reference/react-dom",
        use: "Renders React in the browser.",
        npmPackage: "react-dom",
      },
      {
        name: "React Router",
        url: "https://reactrouter.com/",
        use: "Page routing and navigation.",
        npmPackage: "react-router",
      },
      {
        name: "TanStack Query",
        url: "https://tanstack.com/query",
        use: "Data fetching, caching and polling.",
        npmPackage: "@tanstack/react-query",
      },
      {
        name: "Zod",
        url: "https://zod.dev/",
        use: "Runtime validation of every API response and request.",
        npmPackage: "zod",
      },
      {
        name: "AWS Amplify Auth",
        url: "https://docs.amplify.aws/javascript/build-a-backend/auth/",
        use: "Amazon Cognito sign-up, SRP sign-in and TOTP MFA.",
        npmPackage: "aws-amplify",
      },
    ],
  },
  {
    title: "Development and testing tools",
    items: [
      {
        name: "Vite",
        url: "https://vite.dev/",
        use: "Dev server and production build.",
        npmPackage: "vite",
      },
      {
        name: "@vitejs/plugin-react",
        url: "https://github.com/vitejs/vite-plugin-react",
        use: "React support for Vite.",
        npmPackage: "@vitejs/plugin-react",
      },
      {
        name: "TypeScript",
        url: "https://www.typescriptlang.org/",
        use: "Static typing (strict mode).",
        npmPackage: "typescript",
      },
      {
        name: "Vitest",
        url: "https://vitest.dev/",
        use: "Unit and scenario tests.",
        npmPackage: "vitest",
      },
      {
        name: "React Testing Library",
        url: "https://testing-library.com/",
        use: "Component tests from the user's perspective.",
        npmPackage: "@testing-library/react",
      },
      {
        name: "Testing Library DOM",
        url: "https://testing-library.com/docs/dom-testing-library/intro",
        use: "DOM queries for tests.",
        npmPackage: "@testing-library/dom",
      },
      {
        name: "user-event",
        url: "https://testing-library.com/docs/user-event/intro",
        use: "Simulated user input in tests.",
        npmPackage: "@testing-library/user-event",
      },
      {
        name: "jest-dom",
        url: "https://github.com/testing-library/jest-dom",
        use: "DOM assertions in tests.",
        npmPackage: "@testing-library/jest-dom",
      },
      {
        name: "jsdom",
        url: "https://github.com/jsdom/jsdom",
        use: "Browser environment for unit tests.",
        npmPackage: "jsdom",
      },
      {
        name: "Mock Service Worker (MSW)",
        url: "https://mswjs.io/",
        use: "Serves the simulated API in development and tests.",
        npmPackage: "msw",
      },
      {
        name: "Playwright",
        url: "https://playwright.dev/",
        use: "End-to-end tests at phone, tablet and desktop sizes.",
        npmPackage: "@playwright/test",
      },
      {
        name: "axe-core for Playwright",
        url: "https://github.com/dequelabs/axe-core-npm",
        use: "Automated WCAG 2.1 AA accessibility checks.",
        npmPackage: "@axe-core/playwright",
      },
      { name: "ESLint", url: "https://eslint.org/", use: "Linting.", npmPackage: "eslint" },
      {
        name: "@eslint/js",
        url: "https://eslint.org/",
        use: "ESLint recommended rules.",
        npmPackage: "@eslint/js",
      },
      {
        name: "typescript-eslint",
        url: "https://typescript-eslint.io/",
        use: "Type-aware lint rules.",
        npmPackage: "typescript-eslint",
      },
      {
        name: "eslint-plugin-react-hooks",
        url: "https://react.dev/reference/eslint-plugin-react-hooks",
        use: "React hooks lint rules.",
        npmPackage: "eslint-plugin-react-hooks",
      },
      {
        name: "globals",
        url: "https://github.com/sindresorhus/globals",
        use: "Global variable lists for ESLint.",
        npmPackage: "globals",
      },
      {
        name: "Prettier",
        url: "https://prettier.io/",
        use: "Code formatting.",
        npmPackage: "prettier",
      },
      {
        name: "@types/react",
        url: "https://github.com/DefinitelyTyped/DefinitelyTyped",
        use: "Type definitions.",
        npmPackage: "@types/react",
      },
      {
        name: "@types/react-dom",
        url: "https://github.com/DefinitelyTyped/DefinitelyTyped",
        use: "Type definitions.",
        npmPackage: "@types/react-dom",
      },
      {
        name: "@types/node",
        url: "https://github.com/DefinitelyTyped/DefinitelyTyped",
        use: "Type definitions.",
        npmPackage: "@types/node",
      },
      {
        name: "AutoBrew shared contracts (shared/)",
        use: "In-repo package: schemas shared by firmware, cloud and web.",
        npmPackage: "@autobrew/shared",
      },
      {
        name: "AutoBrew device simulator (tools/simulator/)",
        use: "In-repo package: deterministic simulated devices for development and tests.",
        npmPackage: "@autobrew/simulator",
      },
    ],
  },
  {
    title: "Cloud services and APIs",
    items: [
      {
        name: "AWS IoT Core",
        url: "https://aws.amazon.com/iot-core/",
        use: "MQTT broker with mutual TLS for the gateway.",
      },
      {
        name: "Amazon DynamoDB",
        url: "https://aws.amazon.com/dynamodb/",
        use: "Readings, history, commands and ownership.",
      },
      {
        name: "AWS Lambda",
        url: "https://aws.amazon.com/lambda/",
        use: "API and ingest handlers.",
      },
      {
        name: "Amazon API Gateway",
        url: "https://aws.amazon.com/api-gateway/",
        use: "HTTPS REST API with Cognito authorizer.",
      },
      {
        name: "Amazon Cognito",
        url: "https://aws.amazon.com/cognito/",
        use: "User accounts and sign-in.",
      },
      {
        name: "Amazon CloudFront and S3",
        url: "https://aws.amazon.com/cloudfront/",
        use: "HTTPS hosting for this app.",
      },
      {
        name: "AWS Secrets Manager",
        url: "https://aws.amazon.com/secrets-manager/",
        use: "Holds the assistant's language model API key and the history cursor key.",
      },
    ],
  },
  {
    title: "Assistant",
    items: [
      {
        name: "OpenAI GPT 6 Luna",
        url: "https://developers.openai.com/api/docs/models",
        use: "Language model that answers questions on the Assistant page, at its lowest thinking setting. Each answer shows the model ID it came from.",
      },
      {
        name: "OpenAI-compatible Chat Completions API",
        url: "https://platform.openai.com/docs/api-reference/chat",
        use: "Request format the assistant uses to call the language model. Many providers and self-hosted model servers support it.",
      },
    ],
  },
  {
    title: "Local development stack",
    items: [
      {
        name: "Docker Compose",
        url: "https://docs.docker.com/compose/",
        use: "Runs the offline stand-ins for the AWS services.",
      },
      {
        name: "Eclipse Mosquitto",
        url: "https://mosquitto.org/",
        use: "Local MQTT broker with mutual TLS and per-gateway ACLs (stand-in for IoT Core).",
      },
      {
        name: "Amazon DynamoDB Local",
        url: "https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DynamoDBLocal.html",
        use: "Local copy of the AutoBrew table.",
      },
      {
        name: "cognito-local",
        url: "https://github.com/jagregory/cognito-local",
        use: "Local user pool emulator (stand-in for Cognito).",
      },
      {
        name: "NGINX (unprivileged image)",
        url: "https://github.com/nginx/docker-nginx-unprivileged",
        use: "HTTPS proxy in front of cognito-local with the shared TLS policy and headers.",
      },
      {
        name: "OpenSSL",
        url: "https://www.openssl.org/",
        use: "Creates the local development certificates.",
      },
    ],
  },
  {
    title: "Hardware platforms",
    items: [
      {
        name: "Nordic nRF52840 / nRF Connect SDK",
        url: "https://www.nordicsemi.com/Products/nRF52840",
        use: "Sensor node.",
      },
      {
        name: "Espressif ESP32-S3 / ESP-IDF",
        url: "https://www.espressif.com/en/products/socs/esp32-s3",
        use: "Gateway.",
      },
    ],
  },
  {
    title: "Standards and guidance",
    items: [
      { name: "WCAG 2.1", url: "https://www.w3.org/TR/WCAG21/", use: "Accessibility target (AA)." },
      {
        name: "OWASP ASVS 4.0",
        url: "https://owasp.org/www-project-application-security-verification-standard/",
        use: "Web security requirements (Level 2).",
      },
      {
        name: "ETSI EN 303 645",
        url: "https://www.etsi.org/deliver/etsi_en/303600_303699/303645/",
        use: "Consumer IoT security baseline.",
      },
    ],
  },
  {
    title: "Videos",
    items: [
      {
        name: "YouTube embedded player (privacy-enhanced mode)",
        url: "https://support.google.com/youtube/answer/171780",
        use: "Hosts the pitch and milestone videos shown on the Home page.",
      },
    ],
  },
  {
    title: "AI tools",
    items: [
      {
        name: "Claude Opus 5.5 with Claude Code",
        use: "Main programming help and documentation lookups.",
      },
      {
        name: "Gemini Neon",
        use: "Research, and a second opinion when another model's answer was unclear.",
      },
      {
        name: "ChatGPT Astra 6.2",
        use: "Early research and architecture review.",
      },
    ],
  },
];
