---
'@lexical/y': patch
---

[fix] A caret on the blank line Shift+Enter leaves at the end of a paragraph stays there when a collaborator edits the document, instead of moving to the end of the line above

Verify: with two clients, press Shift+Enter at the end of a paragraph in one, type in another paragraph in the other, then type in the first: the text goes on the new line.
