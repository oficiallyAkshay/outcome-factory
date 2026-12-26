A GitHub read sent with its saved ETag that gets a 5xx answer, or an answer cut off, is asked once more at once without the ETag; if that fails too, the fault is thrown as GitHub's.
