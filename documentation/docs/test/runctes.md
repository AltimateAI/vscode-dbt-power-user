---
title: Run CTEs — Power User for dbt
description: "Execute individual CTEs within a dbt model to inspect intermediate results without running the full model."
---

# Preview CTEs (Common Table Expressions)

Power User for dbt allows you to preview individual CTEs (Common Table Expressions) within your dbt models, making it easier to debug and understand complex queries by examining each component separately.

<div style="position: relative; box-sizing: content-box; max-height: 80vh; max-height: 80svh; width: 100%; aspect-ratio: 1.5470008952551477; padding: 40px 0 40px 0;"><iframe src="https://app.supademo.com/embed/cmc2e5dnokjiqsn1rupca8l9o?embed_v=2" loading="lazy" title="Preview CTE Results using Power User for dbt Extension" allow="clipboard-write" frameborder="0" webkitallowfullscreen="true" mozallowfullscreen="true" allowfullscreen style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;"></iframe></div>

## What are CTEs?

Common Table Expressions (CTEs) are temporary named result sets that exist within the execution scope of a single SQL statement. They help break down complex queries into more manageable, readable pieces. In dbt, CTEs are often used to organize complex transformations into logical steps.

## Preview Individual CTEs

### Using the CTE Preview Feature

You can preview the results of individual CTEs within your dbt model:

1. **Open your dbt model** in the editor
2. **Locate the CTE** you want to preview
3. **Click on Execute CTE** right above the CTE

### Turn off the CTE code lenses

To hide **Execute CTE** and **Profile CTEs** above your CTEs, add this to your settings:

```json
"dbt.enableCteCodeLens": false
```

Other code lenses in your SQL files stay visible, and the change takes effect right away. Before this setting existed, the only way to hide these lenses was `editor.codeLens`, which hides every code lens.

## Watch the Video

<figure class="video-clip">
<div class="video-clip__frame"><iframe src="https://www.youtube.com/embed/MDN2PSgVAmA?rel=0" title="Debug dbt Models and Profile CTEs in One Click | dbt Power User Spotlight 4" loading="lazy" allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe></div>
<figcaption>Video (8:17): Debug dbt Models and Profile CTEs in One Click | dbt Power User Spotlight 4. <a href="https://www.youtube.com/watch?v=MDN2PSgVAmA" target="_blank" rel="noopener">Watch on YouTube</a>.</figcaption>
</figure>
