import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        coverage: {
            provider: 'istanbul',
            reporter: ['text', 'json', 'lcov'],
            thresholds: {
                lines: 85,
                functions: 85,
                branches: 85,
                statements: 85,
            },
        },
        include: ['test/**/*.test.ts'],
    },
});
