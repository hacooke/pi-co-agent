import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
    resolve: {
        alias: {
            'pi-co-agent': resolve(__dirname, 'src'),
        },
    },
    test: {
        environment: 'node',
        coverage: {
            provider: 'istanbul',
            reporter: ['text', 'json', 'lcov'],
        },
        include: ['test/**/*.test.ts'],
    },
});
