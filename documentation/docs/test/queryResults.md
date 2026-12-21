---
title: Query Results Panel — Power User for dbt
description: "View query results in a rich, filterable table panel inside VS Code with Power User for dbt."
---

You can preview the resulting data and SQL query from your code with the extension, export it as CSV and do further analysis. You can also use [Altimate Code](../teammates/altimate-code.md) to explain your SQL or to profile a query for performance.

## Preview results, export and analyze

You can preview results for the entire dbt model or select part of the dbt model to preview results only for that selection. After you select, Press Cmd+Enter (Mac) or Control+Enter (Windows/Linux) to run a query.

<interactive demo of preview query results>

<div style="position: relative; padding-bottom: calc(60.84217448487505% + 44px); height: 0;"><iframe src=https://app.supademo.com/embed/S4uCGtgs_jisbJs5SfJzZ frameborder="0" webkitallowfullscreen="true" mozallowfullscreen="true" allowfullscreen style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;"></iframe></div>

/// details | You can also preview query results via "execute dbt SQL" operation from the toolbar on the top right corner. You have to click on the "play" button as shown in the image below.
![preview results from toolbar](images/previewresultsToolbar.png)
///

/// details | You can view and copy the SQL query that was executed to get the data results.

In order to view executed SQL query, you need to click on SQL tab inside "Query Results" bottom panel.
There is a copy SQL button also, it becomes visible only when you hover over the top right corner.
![copy sql button](images/copysqlbutton.png)

///

## Downloading and copying query results

You can also download and copy the query results directly from the Query Results panel toolbar. Use **Export** to save results as CSV, or the copy icon to copy rows in CSV or JSON format.

![Export and copy query results](images/exportCopyQueryResults.png)

## Configure settings for query preview

There are multiple actions available as actions on the top of query results preview window. Please click “configure” button to make it visible.

| Action      | Details                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| Dark Mode   | You can change configuration of preview results display to light, dark, solarized etc. display modes |
| Scroll Mode | Free scroll or aligned scroll                                                                        |
| Read only   | Read only or editable mode (Note: editable mode doesn’t save values in the database)                 |
| Reset       | Reset button to reset the view                                                                       |
| Export      | You can export the data in CSV format                                                                |
| Copy        | You can copy the data shown in the preview. There are multiple options like CSV and JSON format      |

Query preview is limited to 500 rows by default, this can be configured in Settings area or you can configure query results options in "Help" tab in the bottom panel as below.

You can also change table zoom level with 'scale' setting so you can see more columns in a single view or you can clear results by clicking “clear results” button.

![Query results settings](images/queryresultsSettings.png)

## Explain with Altimate Code

Open the "SQL" tab inside the "Query Results" bottom panel and click the "Explain with Altimate Code" button shown above the SQL. [Altimate Code](../teammates/altimate-code.md) opens in a chat and explains the code from the file you have open in the editor, or the part you have selected.

![Explain with Altimate Code](images/explainWithAltimateCode.gif)

## Profile this query

Once a query returns results, a "Profile with Altimate Code" button appears in the "Query Results" toolbar. Click it to start an [Altimate Code](../teammates/altimate-code.md) session that reviews your query for performance bottlenecks, data distribution issues and optimization opportunities.

![Profile this query](images/profileThisQuery.gif)

## Compare Query Results

You can save query results by opening in a tab. Then, make changes to a query and run query results.
Now, you can compare previous results with new results easily as below:

<div style="position: relative; padding-bottom: calc(101.2290950744559% + 42px); height: 0;"><iframe src="https://app.supademo.com/embed/clyjc445z035z1y2pqv8z7oyd" loading="lazy" title="Compare results" allow="clipboard-write" frameborder="0" webkitallowfullscreen="true" mozallowfullscreen="true" allowfullscreen style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;"></iframe></div>

## Run an ad-hoc query

You can run ad hoc SQL queries or dbt Models in the "Query Results" tab
![New Query](images/newQuery.gif)

## Watch the Video

<figure class="video-clip">
<div class="video-clip__frame"><iframe src="https://www.youtube.com/embed/uMptd4t_mGI?rel=0" title="dbt SQL Review in One Click: Profile Query | dbt Power User Spotlight 1" loading="lazy" allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe></div>
<figcaption>Video (3:46): dbt SQL Review in One Click: Profile Query | dbt Power User Spotlight 1. <a href="https://www.youtube.com/watch?v=uMptd4t_mGI" target="_blank" rel="noopener">Watch on YouTube</a>.</figcaption>
</figure>
