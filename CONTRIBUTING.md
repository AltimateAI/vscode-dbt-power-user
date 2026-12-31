# Contributing Guidelines

Thank you for your interest in contributing to the dbt™ Power User extension! We greatly appreciate the dedication of our community members in helping us enhance this project.

## Bug Reports and Feature Requests

One of the simplest ways to contribute is by sharing your thoughts with us. If you come across any bugs or have ideas for new features or improvements, please start a discussion in our dedicated channel: `#tools-dbt-power-user` on the [dbt™ community Slack](https://getdbt.slack.com/archives/C05KPDGRMDW). Additionally, take a look at the [GitHub issues](https://github.com/innoverio/vscode-dbt-power-user/issues) to see if the topic has already been raised. If not, feel free to create a new issue. Your detailed bug reports, along with steps to reproduce the issue and relevant environment information, are invaluable to us and other contributors.

## How to Contribute

We warmly welcome contributions from our active community! If you're interested in contributing to the extension, follow these steps:

1. **Fork the Repository:** Start by forking the repository to your own GitHub account.

1. **Clone the Repository:** Clone your forked repository to your local machine:

   ```bash
   git clone https://github.com/your-username/vscode-dbt-power-user.git
   cd vscode-dbt-power-user
   ```

1. **Set Up Development Environment:** Setting up the development environment for the dbt™ Power User extension is designed to be straightforward. Most of the setup is already prepared, but you might need to follow a few steps to ensure a smooth experience:

   1. **Install Node.js and npm:** If you haven't already, make sure you have Node.js and npm (Node Package Manager) installed on your machine. You can download and install them from the [official Node.js website](https://nodejs.org/). When choosing a Node.js version, we recommend installing the latest LTS (Long-Term Support) version as recommended on the website to take advantage of the latest features, optimizations, and bugfixes.

   1. **Install Required Node Packages:** In the root directory of your cloned repository (`vscode-dbt-power-user`), open a terminal and run the following command to install the required Node.js packages:

      ```bash
      npm install
      npm run install:panels
      ```

   1. **Start Debugging:** In the Visual Studio Code interface, navigate to the "Run and Debug" sidebar. Click on "Launch Extension" to start the debugging process. This will open a new window with the dbt™ Power User extension installed. During this debug session, the existing installation of dbt-power-user will be overridden, allowing you to test your changes without affecting the installed extension.
      - **Note:** If you're running the dbt Power User extension in debug mode using `Debug Extension` and you make changes to the extension's code, you can see those changes take effect immediately by reloading the VS Code instance where the extension is running.
      - To reload the VS Code instance in debug mode, you can either:
        - Use the command "Developer: Reload Window" from the command palette by pressing Ctrl + Shift + P and typing "Developer: Reload Window".
        - Simply press Ctrl/Cmd + R to reload the VS Code instance.
   1. **Open a dbt™ Project as a Target:** To effectively test your changes, open a dbt™ project as a target. You can either use an existing project or create a new virtual environment with the necessary dbt™ package installed. Creating a virtual environment ensures a clean environment that won't interfere with any existing dbt™ installations. It's important to note that the dbt™ Power User extension itself does not require any Python/dbt™ installation.

   1. **Explore and Test:** With the extension debug window open and your dbt™ project loaded, take the time to explore and test your changes. Verify that the extension behaves as expected and that your changes integrate seamlessly.

   Following these steps will help you establish a productive development environment for contributing to the dbt™ Power User extension. If you encounter any issues during setup, don't hesitate to reach out to the community for assistance.

1. **Make Your Changes:** Feel free to implement the changes or new features you have in mind. If you're new to contributing, our [contributing page](https://github.com/innoverio/vscode-dbt-power-user/contribute) is a great starting point. Choose an issue listed there and familiarize yourself with the extension.

1. **Thorough Testing:** Test your changes thoroughly to ensure they work as expected.

1. **Clear Commit Messages:** Write clear and descriptive commit messages.

1. **Push Changes:** Push the changes to your forked repository.

1. **Create a Pull Request:** Submit a pull request to the main repository, explaining the purpose and details of your changes.

## Code Style and Formatting

Maintaining consistent code style and formatting is crucial for readability and collaboration. Ensure your code aligns with the existing conventions and formatting guidelines used in the project.

## Adding New Features or Fixing Bugs

When introducing new features or addressing bugs, consider the current codebase and community needs. Engage in discussions with fellow community members if you're unsure about design decisions or implementation details.

## Local Development with @altimateai/dbt-integration Library

When working on the extension, you may need to develop against a local version of the `@altimateai/dbt-integration` library instead of the published npm package. This allows you to test changes to both the extension and the integration library simultaneously.

### Setup for Local Development

1. **Clone the dbt-integration repository:** First, ensure you have the `altimate-dbt-integration` repository cloned as a sibling directory to this project:

   ```bash
   cd /path/to/your/projects
   git clone https://github.com/altimateai/altimate-dbt-integration.git
   cd vscode-dbt-power-user
   ```

   Your directory structure should look like:

   ```
   /path/to/your/projects/
   ├── altimate-dbt-integration/
   └── vscode-dbt-power-user/
   ```

2. **Switch to local development mode:** Modify the following configuration files to use the local TypeScript source instead of the npm package:

   **jest.config.js**: Uncomment the local development lines:

   ```javascript
   // Development: use local TypeScript source (same as webpack and tsconfig)
   "^@altimateai/dbt-integration$":
     "<rootDir>/../altimate-dbt-integration/src/index.ts",
   // Production: use npm package (commented out for development)
   // "^@altimateai/dbt-integration$": "@altimateai/dbt-integration",
   ```

   **tsconfig.json**: Update the configuration:

   ```json
   {
     // "rootDir": "src",
     "rootDirs": ["src", "../altimate-dbt-integration/src"],
     "paths": {
       "@altimateai/dbt-integration": [
         "../altimate-dbt-integration/src/index.ts"
       ],
       "@extension": ["./src/modules.ts"],
       "@lib": ["./src/lib/index"]
     }
   }
   ```

   **webpack.config.js**: Update the alias and copy plugin configurations:

   ```javascript
   // In resolve.alias section:
   "@altimateai/dbt-integration": path.resolve(
     __dirname,
     "../altimate-dbt-integration/src/index.ts",
   ),

   // In CopyWebpackPlugin, comment out production copies and uncomment development copies:
   // Development: use local Python files
   {
     from: path.resolve(
       __dirname,
       "../altimate-dbt-integration/node_modules/python-bridge/node_python_bridge.py",
     ),
     to: "node_python_bridge.py",
   },
   // ... (other local file copies)
   ```

### Switching Back to Production Mode

When you're done with local development, revert the configuration changes to use the published npm package:

1. **jest.config.js**: Comment out local development lines and uncomment production lines
2. **tsconfig.json**: Set `"rootDir": "src"` and remove the local path mapping
3. **webpack.config.js**: Remove local alias and use npm package copies in CopyWebpackPlugin

### Benefits of Local Development Mode

- **Real-time changes**: Modify both the extension and integration library simultaneously
- **Debugging**: Set breakpoints and debug across both codebases
- **Testing**: Test integration library changes before publishing
- **Development workflow**: Faster iteration when working on features that span both repositories

### Important Notes

- Ensure both repositories are on compatible branches when doing local development
- The local development setup expects the `altimate-dbt-integration` directory to be a sibling of `vscode-dbt-power-user`
- Always test with the production npm package configuration before submitting pull requests
- The Python files from the integration library are copied during the webpack build process

## Testing

Comprehensive testing is essential for maintaining the extension's stability and reliability. While adding new features or fixing bugs, run tests locally helps ensure your changes don't introduce regressions.

## Releasing

For maintainers.

1. Merge a pull request that bumps `version` in `package.json`.
2. Create a GitHub release from `master`. Its tag is the bare version, for example `1.2.3`.
3. `ci.yml` builds and checks one VSIX per platform. It stops if the tag doesn't match `package.json` or the commit isn't on `master`.
4. Ask an approver to open the workflow run, choose **Review deployments**, select `marketplace-release` and approve. You can't approve a release you created.
5. The same VSIX files are published to the Visual Studio Marketplace and Open VSX.

Before approving, check that you expected this release, that its version is right, and that you recognise the changes since the last one. If not, reject it. Approve within four weeks: the built files are deleted after 30 days, and then every job has to be re-run. If you re-run failed publish jobs, they need approval again.

Never move a tag after creating its release: publishing stops if the tag no longer points at the commit that was built.

### The `marketplace-release` environment

Publishing refuses to start unless this environment exists and is protected. An admin sets it up under **Settings → Environments**:

- **Required reviewers**: the approvers, with **Prevent self-review** on.
- **Allow administrators to bypass configured protection rules**: off.
- **Deployment branches and tags**: only tags matching `*.*.*`.
- **Environment secrets**: `VSCE_PAT` and `OVSX_PAT`. Keep them only here, not as repository secrets.

## Security

If you identify security vulnerabilities or potential issues, please report them responsibly. Reach out to the maintainers directly to discuss and report the issue privately.

## Credits and Acknowledgments

Our heartfelt thanks go out to all the contributors and our vibrant community members who have supported this project. Your contributions are a cornerstone of our progress. We also want to acknowledge that the dbt™ logo is a trademark of dbt Labs, Inc.

## Feedback and Communication

Open communication is a core value of our community. Join discussions on our GitHub repository, participate in issue discussions, and provide feedback on proposed changes.

Thank you for being a vital part of our open-source community! Your contributions help us enhance the dbt™ Power User extension, providing an improved experience for all users.
