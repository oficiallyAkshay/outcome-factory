A proof line and its outcome review now share the work by one rule. While a proof line is open, its proof check files the fix when it keeps missing, as before. Ten minutes after the last ticket of the line closes, the outcome review runs if the line is not met, whatever the interval of the proof. It takes in every line of the outcome whose tickets are closed and that is not met, and looks for a structural block: a job that is not loaded, a setting that does not exist, a mode that is off, code that is not there. It files what removes the block. For a line with no number it names in `gapNext` when the next run is due, and the engine looks again after that run, at most 3 times for the same finished tickets.

Before, a line whose proof said `only 0 of 10 jobs have run yet` waited with no look, also when the job behind it was never set up. A line that read not met, or whose ticket left a part open, was looked at at once and alone.

The review also sees each live check a build handed over, which starts no review by itself.

An open outcome carries `nextReview` (API 0.23.0): when its outcome review looks next, so a card can show the time left.
