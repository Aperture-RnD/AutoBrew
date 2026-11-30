/**
 * Cloud-side node settings owned by the user (never sent to the device). Anything that
 * changes device behaviour (mode, rules, outputs, interval) goes through the command
 * endpoint instead, so the UI can always show device-reported state for it.
 */
import { z } from 'zod';
import { label } from '../common.js';
import { ChannelIndex, MAX_CHANNELS, MAX_OUTPUTS, OutputIndex } from '../device/model.js';

/** Max length of a node display name. */
export const DISPLAY_NAME_MAX = 64;
/** Max length of a channel/output label. */
export const LABEL_MAX = 32;

export const ChannelLabel = z.strictObject({ ch: ChannelIndex, label: label(LABEL_MAX) });
export const OutputLabel = z.strictObject({ id: OutputIndex, label: label(LABEL_MAX) });

/** Full settings document. */
export const NodeSettings = z.strictObject({
  displayName: label(DISPLAY_NAME_MAX),
  channelLabels: z
    .array(ChannelLabel)
    .max(MAX_CHANNELS)
    .refine((a) => new Set(a.map((x) => x.ch)).size === a.length, 'duplicate channel label'),
  outputLabels: z
    .array(OutputLabel)
    .max(MAX_OUTPUTS)
    .refine((a) => new Set(a.map((x) => x.id)).size === a.length, 'duplicate output label'),
});
export type NodeSettings = z.infer<typeof NodeSettings>;

/** PATCH body: any subset of settings, at least one field. Arrays replace wholesale. */
export const NodeSettingsPatch = NodeSettings.partial().refine((p) => Object.keys(p).length > 0, {
  message: 'at least one setting is required',
});
export type NodeSettingsPatch = z.infer<typeof NodeSettingsPatch>;
