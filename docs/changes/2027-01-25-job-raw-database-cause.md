## A job that reaches for the raw database has its own cause

A step that reads the raw database through its job's handle now ends with the cause `job-raw-database` and an error that says so, in place of "Cannot read properties of undefined (reading 'prepare')" with no cause. The job-handle fix that came before it already stops the job from reading it after a stop.
