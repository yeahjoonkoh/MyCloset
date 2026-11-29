# ANSUR II public data

Downloaded 2026-11-28 with `curl` from the Penn State OPEN Design Lab ANSUR II page,
https://www.openlab.psu.edu/ansur2/ (the page links "ANSUR II MALE Public.csv" and
"ANSUR II FEMALE Public.csv" to the URLs below). Files are unmodified.

| File | Source URL | Bytes | Data rows | SHA-256 |
|---|---|---|---|---|
| `ANSUR_II_FEMALE_Public.csv` | https://tools.openlab.psu.edu/publicData/ANSUR_II_FEMALE_Public.csv | 976,573 | 1,986 | `ed7e800aa97a4d42f8286b988be2fe1883a2e789588169db959864b707d1757a` |
| `ANSUR_II_MALE_Public.csv` | https://tools.openlab.psu.edu/publicData/ANSUR_II_MALE_Public.csv | 2,000,794 | 4,082 | `0547aea0170e5293de519389981135e75803f02e6d40c77ace740decc0caac64` |

## Licence

ANSUR II (2012 Anthropometric Survey of U.S. Army Personnel) was collected by the U.S. Army
Natick Soldier Research, Development and Engineering Center, a U.S. federal government work, and
released publicly in 2017. As a work of the U.S. federal government it is in the public domain
(17 U.S.C. 105); no licence restrictions apply. Cite as:

Gordon, C.C., Blackwell, C.L., Bradtmiller, B., Parham, J.L., Barrientos, P., Paquette, S.P.,
Corner, B.D., Carson, J.M., Venezia, J.C., Rockwell, B.M., Mucher, M., and Kristensen, S., 2015,
"2012 Anthropometric Survey of U.S. Army Personnel: Methods and Summary Statistics."
Report No. NATICK/TR-15/007.

## Format notes

- CRLF line endings, comma-separated, one header row.
- Female file is pure ASCII. Male file contains one Latin-1 byte (0xE9, "Métis" in
  `SubjectsBirthLocation`), so read both as `latin-1`.
- Id column: `SubjectId` (female) vs `subjectid` (male).
- Lengths, breadths and circumferences in **mm**; `weightkg` in **tenths of a kg**;
  `Heightin`/`Weightlbs` are self-reported and not used.
