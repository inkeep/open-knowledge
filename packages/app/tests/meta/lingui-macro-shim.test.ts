import { describe, expect, test } from 'vitest';
import { msg, Plural, plural, Select, select, Trans, t, useLingui } from '../lingui-macro-shim';

describe('lingui-macro-shim — @lingui/core/macro', () => {
  test('t translates and msg retains a descriptor with interpolation values', () => {
    const name = 'Ada';
    expect(t`Hello ${name}`).toBe('Hello Ada');
    const descriptor = msg`Hello ${name}`;
    expect(descriptor).toEqual({ id: 'Hello {0}', message: 'Hello {0}', values: { 0: name } });
    expect(t(descriptor)).toBe('Hello Ada');
  });

  test('t translates and msg retains a descriptor object', () => {
    expect(t({ message: 'Back', comment: 'nav' })).toBe('Back');
    expect(msg({ message: 'Save', comment: 'toolbar' })).toEqual({
      id: 'Save',
      message: 'Save',
      comment: 'toolbar',
    });
  });

  test('t descriptor interpolates {placeholder} values', () => {
    expect(t({ message: 'Hello {name}', values: { name: 'Ada' } })).toBe('Hello Ada');
  });

  test('t descriptor falls back to id when message is absent', () => {
    expect(t({ id: 'greeting.hello' })).toBe('greeting.hello');
  });

  test('t passes a plain string straight through (the t(msg`…`) shape)', () => {
    expect(t(msg`Word wrap`)).toBe('Word wrap');
    expect(t('Already resolved')).toBe('Already resolved');
  });

  test('plural picks the branch and substitutes #', () => {
    expect(plural(1, { one: '# item', other: '# items' })).toBe('1 item');
    expect(plural(5, { one: '# item', other: '# items' })).toBe('5 items');
  });

  test('plural treats value=0 as other (English has no zero plural form)', () => {
    expect(plural(0, { one: '# item', other: '# items' })).toBe('0 items');
  });

  test('select picks the matching case, falling back to other', () => {
    expect(select('admin', { admin: 'Admin', other: 'User' })).toBe('Admin');
    expect(select('guest', { admin: 'Admin', other: 'User' })).toBe('User');
  });
});

describe('lingui-macro-shim — @lingui/react/macro', () => {
  test('useLingui exposes a working t and i18n', () => {
    const { t: lt, i18n } = useLingui();
    expect(lt`Hi ${'there'}`).toBe('Hi there');
    expect(typeof i18n).toBe('object');
  });

  test('useLingui()._ resolves a descriptor (no [object Object])', () => {
    const { _ } = useLingui();
    expect(_('Already a string')).toBe('Already a string');
    expect(_({ message: 'From descriptor' })).toBe('From descriptor');
    expect(_({ message: 'Hi {who}' }, { who: 'Ada' })).toBe('Hi Ada');
  });

  test('Trans / Plural / Select are component functions', () => {
    expect(typeof Trans).toBe('function');
    expect(typeof Plural).toBe('function');
    expect(typeof Select).toBe('function');
  });

  test('Trans renders its children passthrough', () => {
    const out = Trans({ children: 'hello world' }) as { props?: { children?: unknown } };
    expect(out?.props?.children).toBe('hello world');
  });

  test('Trans renders message + values when given the descriptor-prop form', () => {
    const out = Trans({ message: 'Hello {name}', values: { name: 'Ada' } }) as {
      props?: { children?: unknown };
    };
    expect(out?.props?.children).toBe('Hello Ada');
  });

  test('Plural substitutes # and selects the branch', () => {
    const out = Plural({ value: 3, one: '# message', other: '# messages' }) as {
      props?: { children?: unknown };
    };
    expect(out?.props?.children).toBe('3 messages');
  });
});
