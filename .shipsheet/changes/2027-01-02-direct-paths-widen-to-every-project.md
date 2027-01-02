---
kind: fix
---
A `directPaths` setting that lists the same folder for two or more projects (such as `projects/a/inbox` and `projects/b/inbox`) now also covers that folder of every other project. A timed job's first push for a project added later no longer stops a build as a stray push to the base.
