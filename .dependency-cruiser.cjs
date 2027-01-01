/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'hooks-must-not-import-prisma',
      comment:
        'hooks/ run in the browser. They must not import the Prisma client. Load data in a server component or route and pass it in. See docs/SOFTWARE_FACTORY.md.',
      severity: 'error',
      from: { path: '^hooks/' },
      to: {
        path: '(^|/)lib/db/prisma\\.(ts|js)$|node_modules/@prisma/client',
        dependencyTypesNot: ['type-only'],
      },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
