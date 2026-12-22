import { defineConfig, devices } from '@playwright/test'
import { webOrigin } from './environment'

const ci = Boolean(process.env.CI)
export default defineConfig({
	testDir: '.',
	outputDir: '../../../work/e2e',
	fullyParallel: true,
	forbidOnly: ci,
	retries: ci ? 1 : 0,
	workers: 2,
	timeout: 60_000,
	expect: { timeout: 15_000 },
	reporter: ci ? [['list'], ['github']] : 'list',
	use: {
		baseURL: webOrigin,
		locale: 'en-US',
		trace: 'retain-on-failure',
		// The runners have no GPU: WebGL is drawn by the processor.
		launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
	},
	projects: [
		{ name: 'desktop', use: { ...devices['Desktop Chrome'] } },
		{ name: 'mobile', grepInvert: /@http/, use: { ...devices['Pixel 7'] } },
	],
})
