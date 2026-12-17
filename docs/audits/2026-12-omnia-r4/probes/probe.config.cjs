const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..', '..', '..');

module.exports = {
  rootDir: ROOT,
  testEnvironment: 'node',
  testMatch: ['<rootDir>/docs/audits/2026-12-omnia-r4/probes/*.cjs'],
  moduleFileExtensions: ['ts', 'js', 'cjs', 'mjs'],
  modulePathIgnorePatterns: ['<rootDir>/packages/.*/dist/'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, esModuleInterop: true } }],
    '^.+\\.cjs$': ['ts-jest', { tsconfig: { module: 'CommonJS', moduleResolution: 'node', allowJs: true, esModuleInterop: true } }],
  },
  moduleNameMapper: {
    '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
    '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
    '^@totemsdk/storage/memory$': '<rootDir>/packages/storage/src/adapters/memory-store.ts',
    '^@totemsdk/storage/fs$': '<rootDir>/packages/storage/src/adapters/file-store.ts',
    '^@totemsdk/omnia$': '<rootDir>/packages/omnia/src/index.ts',
    '^@totemsdk/omnia-router$': '<rootDir>/packages/omnia-router/src/index.ts',
    '^@totemsdk/omnia-host$': '<rootDir>/packages/omnia-host/src/index.ts',
    '^@totemsdk/wots-lease$': '<rootDir>/packages/wots-lease/src/index.ts',
    '^@totemsdk/chain-provider$': '<rootDir>/packages/chain-provider/src/index.ts',
    '^@totemsdk/lookup-node$': '<rootDir>/packages/lookup-node/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
};
