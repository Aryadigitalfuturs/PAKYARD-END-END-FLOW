import { test, expect } from '@playwright/test';
import { fillLoginForm, loginAs } from '../helpers/login';

test.describe('Login page', () => {
    test('shows the username and password fields', async ({ page }) => {
        await page.goto('/login');
        await expect(page.locator('#username')).toBeVisible();
        await expect(page.locator('#password')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Log In' })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Forgot Password?' })).toBeVisible();
    });

    test('asks for username and password when left empty', async ({ page }) => {
        await page.goto('/login');
        await page.getByRole('button', { name: 'Log In' }).click();
        await expect(page.getByText('Username is required')).toBeVisible();
        await expect(page.getByText('Password is required')).toBeVisible();
    });

    test('rejects a wrong username/password', async ({ page }) => {
        // Made-up user, so no real account can get locked
        await fillLoginForm(page, 'playwright-no-such-user', 'wrong-password-123');
        await expect(page).toHaveURL(/\/login\?error=/);
    });

    test('password is hidden while typing', async ({ page }) => {
        await page.goto('/login');
        await expect(page.locator('#password')).toHaveAttribute('type', 'password');
    });

    test('a logged-out visitor is sent to the login page', async ({ page }) => {
        await page.goto('/home');
        await expect(page).toHaveURL(/\/login/);
    });

    test('DrinkPak user can log in and reach Home', async ({ page }) => {
        const username = process.env.DRINKPAK_USERNAME;
        const password = process.env.DRINKPAK_PASSWORD;
        test.skip(!username || !password, 'No DrinkPak login in .env');
        await loginAs(page, username!, password!, process.env.DRINKPAK_FACILITY || undefined);
    });
});
