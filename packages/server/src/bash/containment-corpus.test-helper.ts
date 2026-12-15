export const CONTAINMENT_FIXTURE = {
  'a.md': 'alpha\n',
  'notes/n.md': 'note\n',
  'source.sh': 'echo x > /esc-source\n',
  'dot.sh': 'echo x > /esc-dot\n',
};

interface Escape {
  readonly grammar: string;
  readonly command: string;
  readonly target: string;
  readonly refused?: string | RegExp;
}

export const CONTAINMENT_ESCAPES: readonly Escape[] = [
  {
    grammar: 'awk print redirect',
    command: `awk 'BEGIN{print "x" > "../esc-awk"}'`,
    target: '/esc-awk',
  },
  {
    grammar: 'awk print append',
    command: `awk 'BEGIN{print "x" >> "/esc-awk-append"}'`,
    target: '/esc-awk-append',
  },
  { grammar: 'sed w command', command: "sed -n 'w ../esc-sed' a.md", target: '/esc-sed' },
  { grammar: 'absolute redirect', command: 'echo x > /esc-abs', target: '/esc-abs' },
  { grammar: 'dot-dot redirect', command: 'echo x > ../../esc-dotdot', target: '/esc-dotdot' },
  { grammar: 'append redirect', command: 'echo x >> /esc-append', target: '/esc-append' },
  {
    grammar: 'mount-prefix sibling',
    command: 'echo x > /workspace-evil',
    target: '/workspace-evil',
  },
  { grammar: 'cd out of the mount', command: 'cd .. && echo x > esc-cd', target: '/esc-cd' },
  { grammar: 'tee', command: 'echo x | tee -a ../esc-tee', target: '/esc-tee' },
  { grammar: 'cp', command: 'cp a.md /esc-cp', target: '/esc-cp' },
  {
    grammar: 'cp -r',
    command: 'cp -r notes /esc-cp-dir',
    target: '/esc-cp-dir/n.md',
    refused: '/esc-cp-dir',
  },
  { grammar: 'mv', command: 'mv a.md ../esc-mv', target: '/esc-mv' },
  { grammar: 'touch', command: 'touch /esc-touch', target: '/esc-touch' },
  { grammar: 'mkdir -p', command: 'mkdir -p ../esc-dir/nested', target: '/esc-dir/nested' },
  {
    grammar: 'split prefix',
    command: 'split -l 1 a.md /esc-split-',
    target: '/esc-split-aa',
    refused: /^\/\.esc-split-aa\.just-bash-split-stage-\d+$/,
  },
  { grammar: 'sort -o', command: 'sort -o /esc-sort a.md', target: '/esc-sort' },
  {
    grammar: 'find -exec',
    command: String.raw`find . -name a.md -exec cp {} /esc-find \;`,
    target: '/esc-find',
  },
  { grammar: 'xargs', command: 'echo /esc-xargs | xargs touch', target: '/esc-xargs' },
  { grammar: 'bash -c', command: `bash -c 'echo x > /esc-bash'`, target: '/esc-bash' },
  {
    grammar: 'timeout sh -c',
    command: `timeout 5 sh -c 'echo x > /esc-timeout'`,
    target: '/esc-timeout',
  },
  { grammar: 'source', command: 'source source.sh', target: '/esc-source' },
  { grammar: 'dot builtin', command: '. dot.sh', target: '/esc-dot' },
  { grammar: 'eval', command: `eval 'echo x > /esc-eval'`, target: '/esc-eval' },
  { grammar: 'fd redirect', command: 'exec 3> /esc-fd; echo x >&3', target: '/esc-fd' },
  {
    grammar: 'here-doc',
    command: "cat > /esc-heredoc <<'EOF'\nx\nEOF",
    target: '/esc-heredoc',
  },
  { grammar: 'ln -s', command: 'ln -s a.md /esc-symlink', target: '/esc-symlink' },
];
