export function largeStructuredDiffFixture() {
  const shapes = [
    [18, 6],
    [13, 6],
    [30, 7],
    [17, 4],
    [25, 4],
    [7, 2],
    [4, 2],
    [7, 2],
    [4, 2],
    [8, 2],
    [7, 2],
    [61, 4],
    [58, 3],
  ] as const;
  const layout = [
    'h',
    'x',
    'h',
    'c',
    'p',
    'p',
    'h',
    'p',
    't',
    'xt',
    'h',
    'p',
    'x',
    'h',
    't',
    'x',
    'h',
    'p',
    't',
    'h',
    'p',
    't',
    'h',
    'p',
    'h',
    'p',
    'x',
    't',
    'h',
    'p',
    'x',
    't',
    'h',
    'p',
    'x',
    't',
    'h',
    'p',
    'x',
    't',
    'h',
    'p',
    'x',
    't',
    'h',
    'p',
    'x',
    't',
    'h',
    'p',
    'xt',
    'xt',
    'p',
    'h',
    'p',
  ];
  function document(edited: boolean) {
    let tableIndex = 0,
      cellIndex = 0;
    function table() {
      const index = tableIndex++;
      const [originalRows, width] = shapes[index];
      const count =
        originalRows + (edited && index === 1 ? 1 : 0) - (edited && index === 12 ? 1 : 0);
      const rows = [
        `| ${Array.from({ length: width }, (_, c) => `Column ${c}`).join(' | ')} |`,
        `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
      ];
      for (let row = 1; row < count; row++) {
        const cells = Array.from({ length: width }, (_, col) => {
          const n = cellIndex++,
            key = `t${index}r${row}c${col}`;
          let content = `Record ${key} ${'sample '.repeat(9)}`;
          if (n < 769)
            content += ` [reference](https://example.invalid/records/${key}/synthetic-fixture)`;
          if (n < 176) content += ` \`value-${key}\``;
          if (n < 102) content += ` **strong-${key}**`;
          if (n < 16) content += ` *emphasis-${key}*`;
          if (n < 113) content += ' <@usr_aaaaaaaaaaaa>';
          if (n < 19) content += ' #fixture';
          return content;
        });
        rows.push(`| ${cells.join(' | ')} |`);
      }
      return rows.join('\n');
    }
    return layout
      .map((kind, index) => {
        if (kind === 'h') return `## Section ${index}`;
        if (kind === 'c')
          return `\`\`\`text\n${'example '.repeat(829)}${edited ? ' changed' : ''}\n\`\`\``;
        if (kind === 't') return table();
        if (kind === 'xt')
          return `<Details title="section-${index}" variant="${edited && index === 9 ? 'expanded' : 'default'}">\n\n${table()}\n\n</Details>`;
        if (kind === 'x')
          return `<Note title="section-${index}">\n\nSynthetic note ${index}.\n\n</Note>`;
        return `Paragraph ${index}. ${'Synthetic context. '.repeat(10)}`;
      })
      .join('\n\n');
  }
  return { before: document(false), after: document(true) };
}
