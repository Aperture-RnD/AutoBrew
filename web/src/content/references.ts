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
  /** npm package names, when this entry covers cloud backend or tooling dependencies. */
  readonly packages?: readonly string[];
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
        use: "Amazon Cognito sign-up with email verification and SRP sign-in.",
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
      {
        name: "AWS IoT Rules, Amazon SQS (dead-letter queue) and AWS KMS",
        url: "https://docs.aws.amazon.com/iot/latest/developerguide/iot-rules.html",
        use: "Route device messages to the ingest function, keep failed messages, and encrypt stored data.",
      },
      {
        name: "AWS WAF, Amazon CloudWatch and Amazon SNS",
        url: "https://docs.aws.amazon.com/waf/latest/developerguide/waf-chapter.html",
        use: "Protect the API, log every function and alarm on errors.",
      },
    ],
  },
  {
    title: "Cloud backend libraries",
    items: [
      {
        name: "AWS CDK and constructs",
        url: "https://docs.aws.amazon.com/cdk/",
        use: "Defines every AWS resource as code (infrastructure stacks).",
        packages: ["aws-cdk-lib", "constructs", "aws-cdk"],
      },
      {
        name: "cdk-nag",
        url: "https://github.com/cdklabs/cdk-nag",
        use: "Checks the stacks against AWS security rules on every test run.",
        packages: ["cdk-nag"],
      },
      {
        name: "AWS SDK for JavaScript v3",
        url: "https://github.com/aws/aws-sdk-js-v3",
        use: "DynamoDB, IoT publish, Cognito, SQS and Secrets Manager calls from the Lambdas.",
        packages: [
          "@aws-sdk/client-cognito-identity-provider",
          "@aws-sdk/client-dynamodb",
          "@aws-sdk/client-iot",
          "@aws-sdk/client-iot-data-plane",
          "@aws-sdk/client-secrets-manager",
          "@aws-sdk/client-sqs",
          "@aws-sdk/lib-dynamodb",
        ],
      },
      {
        name: "aws-jwt-verify",
        url: "https://github.com/awslabs/aws-jwt-verify",
        use: "Verifies Cognito sign-in tokens in the API.",
        packages: ["aws-jwt-verify"],
      },
      {
        name: "Powertools for AWS Lambda (TypeScript) logger",
        url: "https://docs.powertools.aws.dev/lambda/typescript/",
        use: "Structured JSON logs from every Lambda.",
        packages: ["@aws-lambda-powertools/logger"],
      },
      {
        name: "MQTT.js",
        url: "https://github.com/mqttjs/MQTT.js",
        use: "MQTT client for the local stack and the simulated gateway.",
        packages: ["mqtt"],
      },
      {
        name: "esbuild",
        url: "https://esbuild.github.io/",
        use: "Bundles each Lambda function for deployment.",
        packages: ["esbuild"],
      },
      {
        name: "yaml",
        url: "https://eemeli.org/yaml/",
        use: "Reads the OpenAPI description in contract tests.",
        packages: ["yaml"],
      },
      {
        name: "Redocly CLI",
        url: "https://redocly.com/docs/cli/",
        use: "Validates the OpenAPI 3.1 API description.",
        packages: ["@redocly/cli"],
      },
      {
        name: "AWS Lambda type definitions",
        url: "https://www.npmjs.com/package/@types/aws-lambda",
        use: "TypeScript types for Lambda events.",
        packages: ["@types/aws-lambda"],
      },
    ],
  },
  {
    title: "Firmware libraries and tools",
    items: [
      {
        name: "Zephyr RTOS",
        url: "https://docs.zephyrproject.org/",
        use: "Operating system, Bluetooth stack and sensor drivers on the nRF52840 nodes.",
      },
      {
        name: "Apache NimBLE",
        url: "https://github.com/apache/mynewt-nimble",
        use: "Bluetooth LE central on the ESP32-S3 gateway.",
      },
      {
        name: "ESP-MQTT",
        url: "https://github.com/espressif/esp-mqtt",
        use: "MQTT 5 client with TLS on the gateway.",
      },
      {
        name: "Espressif Wi-Fi provisioning and the ESP BLE Prov app",
        url: "https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/provisioning/wifi_provisioning.html",
        use: "Entering the gateway's Wi-Fi details from a phone over BLE.",
      },
      {
        name: "Adafruit nRF52 UF2 bootloader",
        url: "https://github.com/adafruit/Adafruit_nRF52_Bootloader",
        use: "Copying firmware onto the Pro Micro nRF52840 over USB.",
      },
      {
        name: "Unity test framework",
        url: "https://github.com/ThrowTheSwitch/Unity",
        use: "Host tests of the gateway's C code.",
      },
      {
        name: "Adafruit nRF52 Arduino core",
        url: "https://github.com/adafruit/Adafruit_nRF52_Arduino",
        use: "Board package for the breadboard bring-up sketch that verified the wiring.",
      },
      {
        name: "DallasTemperature (Arduino)",
        url: "https://github.com/milesburton/Arduino-Temperature-Control-Library",
        use: "DS18B20 readings in the bring-up sketch.",
      },
      {
        name: "OneWire (Arduino)",
        url: "https://github.com/PaulStoffregen/OneWire",
        use: "1-Wire bus for the DS18B20 in the bring-up sketch.",
      },
      {
        name: "Adafruit SHT31 library (Arduino)",
        url: "https://github.com/adafruit/Adafruit_SHT31",
        use: "SHT30 readings in the bring-up sketch.",
      },
      {
        name: "DS18B20 datasheet",
        url: "https://www.analog.com/media/en/technical-documentation/data-sheets/DS18B20.pdf",
        use: "Probe wiring, 1-Wire timing and the temperature conversion.",
      },
      {
        name: "SHT30 datasheet",
        url: "https://sensirion.com/products/catalog/SHT30-DIS-B",
        use: "I2C address, measurement commands and the conversion formulas.",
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
