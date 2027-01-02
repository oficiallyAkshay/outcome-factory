---
kind: fix
---
The release strips image metadata, home paths, private hosts and every word of the private list from the package folders before `npm pack` and from the page folder before it is published, then checks that none is left. It prints counts by rule and kind of file, never a found word. The Mac disk image is built in the app repository and only copied here, so its own build still needs the same step.
