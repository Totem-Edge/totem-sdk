module.exports = {
  rootDir: '../..',
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/unit/omnia-vtxo/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  transformIgnorePatterns: [
    'node_modules/',
  ],
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      tsconfig: {
        module: 'CommonJS',
        moduleResolution: 'node',
        allowJs: true,
        lib: ['ES2022'],
        target: 'ES2022',
        baseUrl: '.',
      },
      diagnostics: false, // workspace subpath exports resolved by moduleNameMapper
    }],
  },
  modulePathIgnorePatterns: ['<rootDir>/packages/.*/dist/'],
  modulePaths: ['<rootDir>/packages/omnia-vtxo/node_modules'],
  moduleNameMapper: {
    '^@totemsdk/core$': '<rootDir>/packages/core/src/index.ts',
    '^@totemsdk/storage$': '<rootDir>/packages/storage/src/index.ts',
    '^@totemsdk/storage/fs$': '<rootDir>/packages/storage/src/adapters/file-store.ts',
    '^@totemsdk/storage/(.*)$': '<rootDir>/packages/storage/src/$1',
    '^@totemsdk/omnia-vtxo$': '<rootDir>/packages/omnia-vtxo/src/index.ts',
    // Rust/WASM package: resolve to the built node binding, not source.
    '^@totemsdk/core-wasm$': '<rootDir>/packages/core-wasm/pkg-node/totemsdk_core_wasm.js',
    '^@totemsdk/core/wasm$': '<rootDir>/packages/core/src/wasm-sync.ts',
    // Generic workspace fallback: resolve any remaining @totemsdk/<pkg> to source.
    '^@totemsdk/(.*)$': '<rootDir>/packages/$1/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
};
