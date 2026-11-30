import { expect, it } from 'vitest';
import { mailboxInitialAssignee } from './mail';

it('prefere o filtro informado na URL ou o padrão do usuário nas caixas globais', () => {
  const global = { box_type: 'global', role: 'mailbox_admin' } as const;
  expect(mailboxInitialAssignee({ view: 'folder' }, global, null)).toBe('me');
  expect(mailboxInitialAssignee({ view: 'folder' }, global, 'any')).toBe('any');
  expect(mailboxInitialAssignee({ view: 'queue' }, global, 'me')).toBe('me');
  expect(mailboxInitialAssignee({ view: 'queue', assigned: 'unassigned' }, global, 'any')).toBe(
    'unassigned',
  );
  expect(mailboxInitialAssignee({ view: 'folder' }, { ...global, role: 'editor' }, 'me')).toBe(
    'me',
  );
  expect(
    mailboxInitialAssignee({ view: 'folder' }, { ...global, box_type: 'individual' }, 'me'),
  ).toBe('any');
  expect(mailboxInitialAssignee({ view: 'label' }, global, 'me')).toBe('any');
});
