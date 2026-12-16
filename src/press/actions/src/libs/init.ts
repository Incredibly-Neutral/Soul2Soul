// The init job is the new-publication homepage. It has no manuscript behind
// it, so it is identified by the literal `init` (and tolerated when a caller
// leaves the id absent) rather than by a content genesis.

import type { S2STemplateConfig } from '@s2s/soul2soul-shared/lit-actions';

export const INIT_ID = 'init';

/** True for the init job's id: `'init'`, or an absent id defensively. */
export const isInitId = (value: unknown): boolean => value == null || value === INIT_ID;

/**
 * Pure, empty template data for the init homepage. No manuscript, no chain, no
 * collections: every template collection slug is present as an empty array so
 * the template can iterate it without fetching anything.
 */
export const buildInitTemplateData = (
  protocolInfo: { gateway?: string } | undefined | null,
  templateConfig: S2STemplateConfig | undefined | null,
  publication?: string,
) => {
  const collections: Record<string, unknown[]> = {};
  for (const collection of templateConfig?.collections ?? []) {
    collections[collection.slug] = [];
  }

  return {
    id: '',
    controller: '',
    language: '',
    author: '',
    locale: '',
    parent: '',
    position: '',
    postType: '',
    reference: '',
    designation: '',
    encrypted: '',
    creationDate: '',
    modifiedDate: '',
    title: '',
    slug: '',
    publication: publication ?? '',
    publications: [],
    content: '',
    base: '',
    tags: [],
    attributes: {},
    custom: {},
    collections,
    path: '/',
    gateway: protocolInfo?.gateway,
    revoked: false,
  };
};
