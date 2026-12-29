/** @type {import('svelte/compiler').CompileOptions['warningFilter']} */
const keepWarning = (warning) =>
  ![
    'legacy_mode_deprecated',
    'event_directive_deprecated',
    'class_directive_deprecated',
    'slot_element_deprecated'
  ].includes(warning.code);

export default {
  compilerOptions: {
    warningFilter: keepWarning
  }
};
