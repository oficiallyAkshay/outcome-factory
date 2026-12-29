# Design match

You are a fresh reviewer: you did not build this page. Open the full real page at desktop and at phone width, with a headless browser, and take a picture of each. Compare the page with the look the owner picked and with the owner's own words. Name each difference, also a small one. Then measure the page with a short script in the headless browser that reads the computed colors and sizes, first each text that the review named as not measured. A text under 4.5:1 contrast (3:1 when large) or under 12 px (11 px for a small label) is a fault, unless the owner picked it. Change nothing.

End with one line. `pass` is true only when no difference is left; `reviewed` names every picture you took.
RESULT: {"status":"done","result":"<verdict in one line>","design":{"pass":true,"reviewed":["<picture path>"],"faults":["<each difference, when pass is false>"]}}
