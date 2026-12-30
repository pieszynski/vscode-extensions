# By hand

Needs no token, which makes it the simplest way to publish a new extension for the first time.

- In the extension's folder run `npm ci`, then `npm run package`
- Upload the `.vsix` file on the [publisher page](https://marketplace.visualstudio.com/manage)

# From GitHub Actions with Trusted Publishing

Recommended by Microsoft. GitHub proves to the Marketplace which workflow is running, so there is no token to store or renew. Based on the [VS Code guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension).

Create one policy for each publish workflow:

- Sign in to the [publisher page](https://marketplace.visualstudio.com/manage) and open the publisher
- Select **Trusted Publishing**, then expand **Create**
- Fill in the policy:
    - Policy name: any name, such as `podpowiadasie`
    - Repository owner: `pieszynski`
    - Repository: `vscode-extensions`
    - Workflow: only the file name from `.github/workflows`, such as `publish-podpowiadasie.yml`
    - Environment: empty, unless the workflow uses a GitHub environment
- Select **Create**

Then, in the workflow:

- Let the job request an identity token:

    ```yaml
    permissions:
      contents: read
      id-token: write
    ```

- Use Node.js 22 or later, and `@vscode/vsce` 4.0.0 or later in the extension's `devDependencies`
- Publish without `VSCE_PAT`:

    ```yaml
    - run: npx vsce publish --oidc
    ```

# From GitHub Actions with a token (being retired)

Both publish workflows work this way, with the token in the `VSCE_PAT` repository secret. On January 27, 2027 Microsoft [retires tokens that cover all accessible organizations](https://devblogs.microsoft.com/devops/retirement-of-global-personal-access-tokens-in-azure-devops/), so move to Trusted Publishing before then.

- Sign in to [Azure DevOps Organizations](https://aex.dev.azure.com/me?mkt=en-US) or [Azure DevOps](https://dev.azure.com/) and sign in with your Microsoft account
- Select organization
- Click "Manage security" action
- If not already in PAT then click ⚙️ (cog) next to profile picture
- Select Personal access tokens
- Click New Token and configure:
    - Name
    - Organization (select all accessible organizations or your specific one)
    - Expiration
    - Scopes required:
        - ✅ Marketplace (publish) (required)
        - ✅ Marketplace (manage) (optional, for extension management)
- Click Create and copy the generated VSCE_PAT.