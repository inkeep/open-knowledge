import { msg } from '@lingui/core/macro';

export const SKILL_NAME_TAKEN = msg({
  message: 'Something else named {name} is already in {root}.',
});

export const SETUP_SKIPS_LINKED_FOLDER = msg({
  message: 'Setup skips {root} because a link points outside the folder OpenKnowledge manages.',
});

export const SKILL_KEPT_IN_PLACE = msg({
  message:
    'This skill was edited or installed by another OpenKnowledge app, so OpenKnowledge left it in place. Delete its folder yourself if you no longer want it.',
});
