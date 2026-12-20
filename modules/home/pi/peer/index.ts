import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { install } from './core.ts';

export default function (pi: ExtensionAPI) {
  install(pi, Type.Object({
    kind: Type.Union([Type.Literal('result'), Type.Literal('blocker')]),
    text: Type.String({ minLength: 1, maxLength: 1500 }),
  }, { additionalProperties: false }));
}
