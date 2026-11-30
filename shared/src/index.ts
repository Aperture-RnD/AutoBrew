/**
 * @autobrew/shared — the single source of truth for AutoBrew contracts.
 * Wire (MQTT) messages, the sensor-agnostic catalog, topic helpers, DynamoDB mapping,
 * and REST DTOs. Change a schema here first, then the code on both sides.
 */
export * from './common.js';
export * from './ids.js';
export * from './catalog.js';
export * from './device/model.js';
export * from './device/command.js';
export * from './device/rules.js';
export * from './device/messages.js';
export * from './topics.js';
export * from './storage.js';
export * from './api/settings.js';
export * from './api/dto.js';
export * from './api/errors.js';
export * from './api/routes.js';
export * from './api/views.js';
export * from './api/openapi.js';
export * from './json-schema.js';
