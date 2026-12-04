// ============================================================================
// s2s author preview <note> — upload + a preview of the publication's current
// version.
// A ciphertext note renders on Lit so its body can be decrypted when the
// publication's pinned action runs unsigned; everything else stays on the dev
// runner. The CLI asks no gate: the action's decrypt gate is the only admission.
// Off-chain: no on-chain offer and no prod mutation (SPEC-author-hosts AD-4).
// ============================================================================

import type { CommandSpec } from '../lib/command';
import { authorWrite } from '../core/author';
import { requireNotePath, resolvePublication, rootTxLine } from './helpers';
import { flagBool } from '../lib/args';
import { NOTE_FLAGS } from './flags';

export const preview: CommandSpec = {
  name: 'preview',
  summary:
    "Upload a note and preview the publication's current version (Lit for a ciphertext version whose pinned action runs unsigned, dev runner otherwise; no on-chain offer, no prod mutation, no gate).",
  params: '<note>',
  flags: NOTE_FLAGS,
  async run(ctx, args) {
    const notePath = requireNotePath(args);
    const publication = await resolvePublication(ctx, args, notePath);

    ctx.out.log(`previewing ${notePath} → ${publication}`);
    const result = await authorWrite(ctx, notePath, publication, {
      render: true,
      publish: false,
      offer: false,
      // Explicit opt-in to republishing a previously-encrypted genesis in the clear.
      allowPlaintext: flagBool(args.flags, 'allow-plaintext'),
    });

    ctx.out.result(
      {
        action: 'preview',
        note: notePath,
        publication: result.publication,
        subdomain: result.subdomain,
        objectId: result.objectId,
        cid: result.kuboCid,
        render: result.render
          ? {
              cid: result.render.cid,
              path: result.render.path,
              previewUrl: result.render.previewUrl,
              rootTx: result.render.rootTx,
              trace: result.render.trace,
            }
          : undefined,
      },
      [
        `Previewed ${notePath}`,
        `  publication : ${result.publication}`,
        `  objectId    : ${result.objectId}`,
        `  cid         : ${result.kuboCid}`,
        result.render
          ? [
              `  render      : ${result.render.cid}`,
              `  path        : ${result.render.path}`,
              `  preview     : ${result.render.previewUrl}`,
              rootTxLine(result.render),
            ].join('\n')
          : '  render      : (none)',
      ].join('\n'),
    );
  },
};
