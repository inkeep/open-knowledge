/**
 * Unit tests for the three sibling write-side primitives in `bridge-intake.ts` — the shared
 * substrate of the Y.Text-is-truth contract (precedent #ytext-is-truth).
 */

import { normalizeBridge, stripFrontmatter } from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ROLLBACK_ORIGIN } from './brain-history.ts';
import {
  composeAndWriteRawBody,
  deriveFragmentFromYtext,
  observeAppliedDeriveLoss,
  replaceRawBody,
} from './bridge-intake.ts';
import { type DeriveLossObservation, detectPairedIntakeLoss } from './bridge-loss-detector.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { mdManager, schema } from './md-manager.ts';

describe('composeAndWriteRawBody — primitive contract', () => {
  let doc: Y.Doc;

  beforeEach(() => {
    doc = new Y.Doc();
  });

  test('writes raw bytes to Y.Text verbatim — no canonicalization', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Heading\n\nbody\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe('# Heading\n\nbody\n');
  });

  test('preserves source-form delimiter `__foo__` (NOT canonicalized to `**foo**`)', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '__foo__\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe('__foo__\n');
  });

  test('preserves source-form delimiter `_foo_` (NOT canonicalized to `*foo*`)', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '_emphasis_\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe('_emphasis_\n');
  });

  test('preserves source-form fence `~~~` (NOT canonicalized to ``` `)', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '~~~js\nconst x = 1;\n~~~\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe('~~~js\nconst x = 1;\n~~~\n');
  });

  test('preserves doc-start `---` thematic break (was: canonicalized to `***`)', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '---\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe('---\n');
  });

  test('preserves frontmatter region byte-equal (no FM canonicalization)', () => {
    const content = '---\ntags:\n  - characters\n  - air-nomads\n---\n# Aang\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe(content);
    const { frontmatter } = stripFrontmatter(doc.getText('source').toString());
    expect(frontmatter).toBe('---\ntags:\n  - characters\n  - air-nomads\n---\n');
  });

  test('preserves CRLF line endings verbatim', () => {
    const content = '# Heading\r\n\r\nbody\r\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe(content);
  });

  test('preserves UTF-8 BOM verbatim', () => {
    const content = '﻿# Heading\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe(content);
  });

  test('XmlFragment derives from parse(body) — fragment matches structural form', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Heading\n\nbody\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    const xmlFragment = doc.getXmlFragment('default');
    expect(xmlFragment.length).toBeGreaterThan(0);
    expect(xmlFragment.length).toBe(2);
  });

  test('XmlFragment does NOT contain frontmatter content', () => {
    const content = '---\ntitle: Test\n---\n# Heading\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    const xmlFragment = doc.getXmlFragment('default');
    const xmlString = xmlFragment.toString();
    expect(xmlString).not.toContain('title: Test');
    expect(xmlString).not.toContain('---');
  });

  test('bridge invariant holds: normalizeBridge(ytext) === normalizeBridge(serialize(fragment) + fm)', () => {
    const content = '---\ntitle: Test\n---\n# Heading\n\nbody\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    const ytext = doc.getText('source').toString();
    const xmlFragment = doc.getXmlFragment('default');
    const fragmentBody = mdManager.serialize(
      yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON(),
    );
    const { frontmatter } = stripFrontmatter(ytext);
    const fragmentFull = `${frontmatter}${fragmentBody}`;

    expect(normalizeBridge(ytext)).toBe(normalizeBridge(fragmentFull));
  });

  test('idempotent — second call with same content does not mutate Y.Text', () => {
    const content = '# Heading\n\nbody\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    let textMutations = 0;
    const observer = (): void => {
      textMutations++;
    };
    const ytext = doc.getText('source');
    ytext.observe(observer);

    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    ytext.unobserve(observer);
    expect(textMutations).toBe(0);
  });

  test('overwrites existing content — replace semantics from caller', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Old\n', 'agent');
    }, FILE_WATCHER_ORIGIN);
    doc.transact(() => {
      composeAndWriteRawBody(doc, '# New\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe('# New\n');
  });

  test('does not call doc.transact() — caller-wrap is mandatory for atomicity', () => {
    let tx = 0;
    doc.on('beforeTransaction', () => {
      tx++;
    });

    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Test\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(tx).toBe(1);
  });

  test('Y.Text is mutated before XmlFragment (write-order contract per FR-30)', () => {
    const events: string[] = [];
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    xmlFragment.observeDeep(() => events.push('xml'));
    ytext.observe(() => events.push('ytext'));

    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Test\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.indexOf('ytext')).toBeLessThan(events.indexOf('xml'));
  });

  test('writes XmlFragment + Y.Text atomically inside one caller-wrap transact', () => {
    let xmlObserved = false;
    let textObserved = false;
    let observedTxOrigin: unknown;
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');

    xmlFragment.observeDeep((_events, transaction) => {
      xmlObserved = true;
      observedTxOrigin = transaction.origin;
    });
    ytext.observe((_event, transaction) => {
      textObserved = true;
      observedTxOrigin = transaction.origin;
    });

    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Test\n', 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(xmlObserved).toBe(true);
    expect(textObserved).toBe(true);
    expect(observedTxOrigin).toBe(FILE_WATCHER_ORIGIN);
  });

  test('preserves intentional leading whitespace (no .trim() per FR-30 D8)', () => {
    const content = '\n\n# Heading\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'agent');
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe(content);
  });

  test('handles empty content without throwing', () => {
    expect(() => {
      doc.transact(() => {
        composeAndWriteRawBody(doc, '', 'agent');
      }, FILE_WATCHER_ORIGIN);
    }).not.toThrow();

    expect(doc.getText('source').toString()).toBe('');
  });

  test('embedResolver context is threaded through to mdManager.parseWithFallback', () => {
    let calledWithBasename = '';
    let calledWithSourcePath = '';
    const embedResolver = {
      resolveEmbed: (basename: string, sourcePath: string): string | null => {
        calledWithBasename = basename;
        calledWithSourcePath = sourcePath;
        return `/resolved/${basename}`;
      },
      sourcePath: 'docs/feature.md',
    };

    doc.transact(() => {
      composeAndWriteRawBody(doc, '![[photo.png]]\n', 'file-watcher', embedResolver);
    }, FILE_WATCHER_ORIGIN);

    expect(calledWithBasename).toBe('photo.png');
    expect(calledWithSourcePath).toBe('docs/feature.md');
  });
});

describe('replaceRawBody — primitive contract', () => {
  let doc: Y.Doc;

  beforeEach(() => {
    doc = new Y.Doc();
  });

  test('writes raw bytes to Y.Text verbatim — no canonicalization', () => {
    doc.transact(() => {
      replaceRawBody(doc, '# Heading\n\nbody\n');
    }, ROLLBACK_ORIGIN);

    expect(doc.getText('source').toString()).toBe('# Heading\n\nbody\n');
  });

  test('preserves source-form delimiters (`__foo__` survives, `_bar_` survives, `~~~` fence survives)', () => {
    doc.transact(() => {
      replaceRawBody(doc, '__foo__\n_bar_\n~~~js\nconst x=1;\n~~~\n');
    }, ROLLBACK_ORIGIN);

    expect(doc.getText('source').toString()).toBe('__foo__\n_bar_\n~~~js\nconst x=1;\n~~~\n');
  });

  test('preserves frontmatter region byte-equal (no FM canonicalization)', () => {
    const content = '---\ntitle: doc\nfoo: bar\n---\n\n# Body\n';
    doc.transact(() => {
      replaceRawBody(doc, content);
    }, ROLLBACK_ORIGIN);

    expect(doc.getText('source').toString()).toBe(content);
  });

  test('preserves CRLF line endings verbatim', () => {
    const content = '# Heading\r\n\r\nbody line one\r\nbody line two\r\n';
    doc.transact(() => {
      replaceRawBody(doc, content);
    }, ROLLBACK_ORIGIN);

    expect(doc.getText('source').toString()).toBe(content);
  });

  test('XmlFragment derives from parse(body) — fragment matches structural form', () => {
    doc.transact(() => {
      replaceRawBody(doc, '# Heading\n\nbody paragraph\n');
    }, ROLLBACK_ORIGIN);

    const xmlFragment = doc.getXmlFragment('default');
    const pmRoot = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
    expect(pmRoot.firstChild?.type.name).toBe('heading');
    expect(pmRoot.lastChild?.type.name).toBe('paragraph');
  });

  test('bridge invariant holds: normalizeBridge(ytext) === normalizeBridge(serialize(fragment) + fm)', () => {
    const content = '---\ntitle: t\n---\n\n# H\n\nbody\n';
    doc.transact(() => {
      replaceRawBody(doc, content);
    }, ROLLBACK_ORIGIN);

    const ytext = doc.getText('source').toString();
    const xmlFragment = doc.getXmlFragment('default');
    const pmRoot = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
    const serialized = mdManager.serialize(pmRoot.toJSON());
    const { frontmatter } = stripFrontmatter(content);
    const reconstituted = `${frontmatter}\n\n${serialized}`;
    expect(normalizeBridge(ytext)).toBe(normalizeBridge(reconstituted));
  });

  test('does not call doc.transact() — caller-wrap is mandatory for atomicity', () => {
    let tx = 0;
    doc.on('beforeTransaction', () => {
      tx++;
    });

    doc.transact(() => {
      replaceRawBody(doc, '# Test\n');
    }, ROLLBACK_ORIGIN);

    expect(tx).toBe(1);
  });

  test('Y.Text is mutated before XmlFragment (write-order contract per FR-30 D4)', () => {
    const events: string[] = [];
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    xmlFragment.observeDeep(() => events.push('xml'));
    ytext.observe(() => events.push('ytext'));

    doc.transact(() => {
      replaceRawBody(doc, '# Test\n');
    }, ROLLBACK_ORIGIN);

    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.indexOf('ytext')).toBeLessThan(events.indexOf('xml'));
  });

  test('writes XmlFragment + Y.Text atomically inside one caller-wrap transact under ROLLBACK_ORIGIN', () => {
    let xmlObserved = false;
    let textObserved = false;
    let observedTxOrigin: unknown;
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');

    xmlFragment.observeDeep((_events, transaction) => {
      xmlObserved = true;
      observedTxOrigin = transaction.origin;
    });
    ytext.observe((_event, transaction) => {
      textObserved = true;
      observedTxOrigin = transaction.origin;
    });

    doc.transact(() => {
      replaceRawBody(doc, '# Test\n');
    }, ROLLBACK_ORIGIN);

    expect(xmlObserved).toBe(true);
    expect(textObserved).toBe(true);
    expect(observedTxOrigin).toBe(ROLLBACK_ORIGIN);
  });

  test('FULL OVERWRITE distinguishing-feature: total ytext bytes deleted+inserted equals new content length, not DMP-incremental', () => {
    doc.transact(() => {
      replaceRawBody(doc, '# Old long original heading\n\nbody\n');
    }, ROLLBACK_ORIGIN);

    const ytext = doc.getText('source');
    let insertCharCount = 0;
    let deleteCharCount = 0;
    const observer = (event: Y.YTextEvent): void => {
      for (const change of event.changes.delta) {
        if (change.insert && typeof change.insert === 'string') {
          insertCharCount += change.insert.length;
        }
        if (change.delete) {
          deleteCharCount += change.delete;
        }
      }
    };
    ytext.observe(observer);

    const newContent = '# New short heading\n';
    doc.transact(() => {
      replaceRawBody(doc, newContent);
    }, ROLLBACK_ORIGIN);

    ytext.unobserve(observer);
    expect(insertCharCount).toBe(newContent.length);
    expect(deleteCharCount).toBe('# Old long original heading\n\nbody\n'.length);
  });

  test('idempotent — second call with identical content does not mutate Y.Text', () => {
    doc.transact(() => {
      replaceRawBody(doc, '# Heading\n');
    }, ROLLBACK_ORIGIN);

    let textMutations = 0;
    const observer = (): void => {
      textMutations++;
    };
    const ytext = doc.getText('source');
    ytext.observe(observer);

    doc.transact(() => {
      replaceRawBody(doc, '# Heading\n');
    }, ROLLBACK_ORIGIN);

    ytext.unobserve(observer);
    expect(textMutations).toBe(0);
  });

  test('handles empty content without throwing', () => {
    expect(() => {
      doc.transact(() => {
        replaceRawBody(doc, '');
      }, ROLLBACK_ORIGIN);
    }).not.toThrow();
    expect(doc.getText('source').toString()).toBe('');
  });
});

describe('deriveFragmentFromYtext — primitive contract', () => {
  let doc: Y.Doc;

  beforeEach(() => {
    doc = new Y.Doc();
  });

  test('writes ZERO bytes to Y.Text — distinguishing-feature pin', () => {
    doc.transact(() => {
      composeAndWriteRawBody(doc, '# Heading\n\nbody\n', 'file-watcher');
    }, FILE_WATCHER_ORIGIN);

    let textMutations = 0;
    const observer = (): void => {
      textMutations++;
    };
    const ytext = doc.getText('source');
    ytext.observe(observer);

    doc.transact(() => {
      deriveFragmentFromYtext(doc);
    }, FILE_WATCHER_ORIGIN);

    ytext.unobserve(observer);
    expect(textMutations).toBe(0);
  });

  test('preserves Y.Text bytes verbatim across the call', () => {
    const seed = '# Heading\n\nbody\n';
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'file-watcher');
    }, FILE_WATCHER_ORIGIN);

    doc.transact(() => {
      deriveFragmentFromYtext(doc);
    }, FILE_WATCHER_ORIGIN);

    expect(doc.getText('source').toString()).toBe(seed);
  });
});

describe('observeAppliedDeriveLoss', () => {
  function seeded(md: string): Y.Doc {
    const doc = new Y.Doc();
    doc.transact(() => {
      composeAndWriteRawBody(doc, md, 'agent');
    }, FILE_WATCHER_ORIGIN);
    return doc;
  }

  function committedRewrite(from: Y.Doc, md: string): Uint8Array {
    const canonical = new Y.Doc();
    Y.applyUpdate(canonical, Y.encodeStateAsUpdate(from));
    const before = Y.encodeStateVector(canonical);
    canonical.transact(() => {
      composeAndWriteRawBody(canonical, md, 'file-watcher');
    }, FILE_WATCHER_ORIGIN);
    return Y.encodeStateAsUpdate(canonical, before);
  }

  function typeIntoFragment(doc: Y.Doc, text: string): void {
    const paragraph = doc.getXmlFragment('default').get(1) as Y.XmlElement;
    const run = paragraph.get(0) as Y.XmlText;
    doc.transact(() => {
      run.insert(run.length, text);
    }, 'wysiwyg-echo');
  }

  function observe(doc: Y.Doc, update: Uint8Array): DeriveLossObservation[] {
    const reports: DeriveLossObservation[] = [];
    observeAppliedDeriveLoss(
      'guide',
      doc,
      (observation) => reports.push(observation),
      undefined,
      () => Y.applyUpdate(doc, update),
    );
    return reports;
  }

  test('a committed rewrite over a fragment-only keystroke reports the keystroke as lost', () => {
    const live = seeded('---\ntitle: Guide\n---\n# Guide\n\nalpha\n');
    const update = committedRewrite(live, '---\ntitle: Guide\n---\n# Guide\n\nbeta\n');
    typeIntoFragment(live, ' pending words');
    expect(live.getText('source').toString()).not.toContain('pending words');

    const [observation] = observe(live, update);

    expect(live.getText('source').toString()).toContain('beta');
    expect(observation).toBeDefined();
    expect(detectPairedIntakeLoss(observation as DeriveLossObservation)).toContain(
      'alpha pending words',
    );
  });

  test('a committed rewrite over a converged document reports nothing lost', () => {
    const live = seeded('# Guide\n\nalpha\n');
    const update = committedRewrite(live, '# Guide\n\nbeta\n');

    const [observation] = observe(live, update);

    expect(detectPairedIntakeLoss(observation as DeriveLossObservation)).toEqual([]);
  });

  test('returns what the apply returns', () => {
    const live = seeded('# Guide\n\nalpha\n');
    expect(
      observeAppliedDeriveLoss(
        'guide',
        live,
        () => {},
        undefined,
        () => 'applied',
      ),
    ).toBe('applied');
  });

  test('a fragment the serializer rejects before the apply still lets the apply run and return', () => {
    const live = seeded('# Guide\n\nalpha\n');
    live.getXmlFragment('default').insert(0, [new Y.XmlText('loose text at the root')]);
    const reports: DeriveLossObservation[] = [];

    const result = observeAppliedDeriveLoss(
      'guide',
      live,
      (observation) => reports.push(observation),
      undefined,
      () => 'applied',
    );

    expect(result).toBe('applied');
    expect(reports).toEqual([]);
  });

  test('a fragment the serializer rejects after the apply keeps what the apply returned', () => {
    const live = seeded('# Guide\n\nalpha\n');
    const reports: DeriveLossObservation[] = [];

    const result = observeAppliedDeriveLoss(
      'guide',
      live,
      (observation) => reports.push(observation),
      undefined,
      () => {
        live.getXmlFragment('default').insert(0, [new Y.XmlText('loose text at the root')]);
        return 'applied';
      },
    );

    expect(result).toBe('applied');
    expect(reports).toEqual([]);
  });
});
