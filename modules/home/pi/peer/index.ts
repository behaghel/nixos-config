import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { install } from './core.ts';

export default function (pi: ExtensionAPI) {
  const text = Type.String({ minLength: 1, maxLength: 1500 });
  const kind = Type.Union([Type.Literal('result'), Type.Literal('blocker')]);
  install(pi, Type.Object({ kind, text }, { additionalProperties: false }),
    Type.Object({ text }, { additionalProperties: false }));
}
