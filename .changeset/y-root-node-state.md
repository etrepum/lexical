---
'@lexical/y': patch
---

[feature] Add a `rootState` option to `@lexical/y` that stores the root's NodeState in the document, so document metadata kept there (such as the playground's page setup) reaches every collaborator, a fresh reader and undo

It is off by default: without it, root NodeState stays on the editor that set it, as before, for apps that share it themselves. Set it on every client of a document (`yCollab`, `createYBinding`, `createYCollabConfig`, `YCollabExtension`'s config or `YBindingOptions`) and in the headless helpers' `HeadlessYConfig`. The values are stored as `s:<key>` attributes of the shared root, which clients without the option ignore.
