<img src="media/images/power-user-icon.png" alt="Power User for dbt" width="96" />

# Power User for dbt™

![Last updated](https://img.shields.io/visual-studio-marketplace/last-updated/innoverio.vscode-dbt-power-user) ![Version](https://img.shields.io/visual-studio-marketplace/v/innoverio.vscode-dbt-power-user) ![Installs](https://img.shields.io/visual-studio-marketplace/i/innoverio.vscode-dbt-power-user) ![Build passing](https://github.com/innoverio/vscode-dbt-power-user/workflows/.github/workflows/ci.yml/badge.svg)

This [open source](https://github.com/AltimateAI/vscode-dbt-power-user) extension makes VSCode seamlessly work with [dbt™](https://www.getdbt.com/).

If you need help with setting up the extension, please check the [documentation](https://help.altimate.ai/dbt-power-user/setup/installation/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs).
For any issues or bugs, please [contact us](https://www.altimate.ai/support?utm_source=dbt-power-user&utm_medium=marketplace) via chat or Slack.

**Features:**

| Feature                                                     | Details                                                                                                                                |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| [Auto-complete dbt™ code](#autocomplete)                    | Auto-fill model names, macros, sources and docs. Click on model names, macros, sources to go to definitions.                           |
| [Preview Query results and Analyze](#querypreview)          | Generate dbt™ model / query results. Export as CSV or analyze results by creating graphs, filters, groups                              |
| [Column lineage](#lineage)                                  | Model lineage as well as column lineage                                                                                                |
| [Generate dbt™ Models](#genmodel)                           | from source files or convert SQL to dbt™ Model (docs)                                                                                  |
| [Generate documentation](#gendoc)                           | Generate model and column descriptions or write in the UI editor. Save formatted text in YAML files.                                   |
| [Defer to prod](#defertoprod)                               | Build your model in development without building (by defering) your upstream models                                                    |
| [Click to run parent / child models and tests](#clicktorun) | Just click to do common dbt™ operations like running tests, parent / child models or previewing data.                                  |
| [Compiled query preview and explanation](#queryexplanation) | Get live preview of compiled query as you write code. Also, generate explanations for dbt™ code written previously (by somebody else) |
| [Project health check](#healthcheck)                        | Identify issues in your dbt™ project like columns not present, models not materialized                                                 |
| [SQL validator](#validateSQL)                               | Identify issues in SQL like typos in keywords, missing or extra parentheses, non-existent columns                                      |
| [Big Query cost estimator](#bqcost)                         | Estimate data that will be processed by dbt™ model in BigQuery                                                                         |
| [Other features](#otherfeatures)                            | dbt™ logs viewer (force tailing)                                                                                                       |

Note: This extension is fully compatible with dev containers, code spaces and remote extension. See [Visual Studio Code Remote - Containers](https://code.visualstudio.com/docs/remote/containers) and [Visual Studio Code Remote - WSL](https://code.visualstudio.com/docs/remote/wsl).
The extension is supported for dbt™ versions above 1.0.

## Features

### <a id="autocomplete">Autocomplete model, macro, source names and click to go to definition</a>

Auto-fill model names, macros, sources and docs. Click on model names, macros, sources to go to definitions. [(docs)](https://help.altimate.ai/dbt-power-user/develop/autocomplete/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![autocomplete](media/images/autocomplete.gif)

### <a id="querypreview">Preview query results and analyze</a>

Generate dbt™ model / query results. Export as CSV or analyze results by creating graphs, filters, groups. [(docs)](https://help.altimate.ai/dbt-power-user/test/queryResults/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![previewquery](media/images/previewquery.gif)

### <a id="lineage">Column lineage</a>

View model lineage as well as column lineage with components like models, seeds, sources, exposures and info like model types, tests, documentation, linkage types. [(docs)](https://help.altimate.ai/dbt-power-user/test/lineage/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![lineage](media/images/lineage.gif)

### <a id="genmodel"> Generate dbt™ Models from source or SQL</a>

Generate dbt™ models from sources defined in YAML [(docs)](https://help.altimate.ai/dbt-power-user/develop/genmodelSource/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs). You can also convert existing SQL to a dbt™ model where references get populated automatically [(docs)](https://help.altimate.ai/dbt-power-user/develop/genmodelSQL/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs).

![genmodel](media/images/genmodel.gif)

### <a id="gendoc"> Generate documentation</a>

Generate model and column descriptions automatically or write descriptions manually in the UI editor. Your descriptions are automatically formatted and saved in YAML files. [(docs)](https://help.altimate.ai/dbt-power-user/document/generatedoc/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![gendoc](media/images/gendoc.gif)

### <a id="defertoprod">Defer to prod</a>

Defer building your upstream models when you make changes in development by referencing production models. Here's [(more info)](https://docs.getdbt.com/blog/defer-to-prod) about the concept. This functionality can be used in dbt™ core with the extension. [(docs)](https://help.altimate.ai/dbt-power-user/test/defertoprod/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

### <a id="clicktorun"> Click to run parent/child models and tests</a>

Just click to do common button operations like executing tests, building or running parent / child models. [(docs)](https://help.altimate.ai/dbt-power-user/develop/clicktorun/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![autocomplete](media/images/runmodeltests.gif)

### <a id="queryexplanation"> Compiled query preview and explanation</a>

Get live preview of compiled query as you write code. Also, generate explanations for dbt™ code written previously (by somebody else). [(docs)](https://help.altimate.ai/dbt-power-user/develop/explanation/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

If you open the preview during startup, it refreshes when your dbt project loads. If no project is loaded for the file, the preview links to [troubleshooting](https://docs.myaltimate.com/troubleshooting/).

![explanation](media/images/explanation.gif)

### <a id="healthcheck"> Project health check</a>

Identify issues in your dbt™ project like columns not present, models not materialized. [(docs)](https://help.altimate.ai/dbt-power-user/govern/governance/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![healthcheck](media/images/healthcheck.gif)

### <a id="validateSQL"> SQL validator</a>

Validate SQL to identify issues like mistyped keywords, extra parentheses, columns not present in the database [(docs)](https://help.altimate.ai/dbt-power-user/test/sqlvalidation/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![sql-validator](media/images/sqlValidation.gif)

### <a id="bqcost"> Big Query cost estimator</a>

Estimate data that will be processed by dbt™ model in BigQuery [(docs)](https://help.altimate.ai/dbt-power-user/test/bigquerycost/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs)

![bqcostestimator](media/images/bqcostestimator.gif)

### <a id="otherfeatures"> Other features</a>

**dbt™ logs view (force tailing)**

![dbt-log](media/images/dbt-log.gif)

Please check [documentation](https://help.altimate.ai/dbt-power-user/setup/faq/?utm_source=dbt-power-user&utm_medium=marketplace&utm_campaign=readme-docs) for additional info.
For any issues or bugs, please [contact us](https://www.altimate.ai/support?utm_source=dbt-power-user&utm_medium=marketplace) via chat or Slack.
