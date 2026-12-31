The outcome review now also starts when the tickets of a Done-when line are all closed and its proof still gives no number. Before, a line whose proof said `only 0 of 10 jobs have run yet` waited with no look, also when the job behind it was never set up. The review starts 10 minutes after the last ticket closed, whatever the interval of the proof, and checks that the number can arrive. It files what is missing, or names in `gapNext` when the next run is due, and the engine looks again after that run. It looks at most 3 times at the same finished tickets. The review also sees each live check a build handed over, which starts no review by itself.


An open outcome carries `nextReview` (API 0.23.0): when its outcome review looks next, so a card can show the time left.
