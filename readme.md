# Bangkok CCTV Explorer

![Bangkok CCTV Explorer data workflow from raw sources to dashboard views](CCTV_workflow.png)

The Explorer combines archived Bangkok CCTV images, vehicle counts, OpenStreetMap road features, Landometer RoadDNA district profiles, and Longdo traffic reports. Dates and hours are shown in Bangkok time (UTC+7).

## Run the Streamlit app

1. Open a terminal in the repository root, the folder that contains this README.
2. Install Streamlit and start the app with the same Python interpreter.

   ```sh
   python -m pip install --upgrade streamlit
   python -m streamlit run dashboard_ready/app.py
   ```

3. Open the local URL printed in the terminal, usually `http://localhost:8501`. Press **Ctrl+C** in the terminal to stop the server.

The app reads prepared dashboard files from [`dashboard_ready/cctv-explorer/dist/`](dashboard_ready/cctv-explorer/dist). Keep that folder beside the app as shown below. For original frame previews, keep the camera subfolders and filenames under `cctv_images/`. The image archive is ignored by Git, so a fresh checkout needs a local copy of the archive for previews.

```text
project/
├── cctv_images/
│   ├── 11/
│   └── ...
└── dashboard_ready/
    ├── app.py
    └── cctv-explorer/
        └── dist/
```

If you see a missing asset error, check that the prepared files are in `dist/`. If a frame preview fails, check that the indexed image exists under `cctv_images/<camera_id>/` with its original filename. The app uses Streamlit’s v2 component API to connect the dashboard to local files. [Streamlit launch guide](https://docs.streamlit.io/develop/concepts/architecture/run-your-app) · [Streamlit v2 components](https://docs.streamlit.io/develop/concepts/custom-components/components-v2)

## What each page tells you

### Accident Watch

Use the **priority filter**, **hotspot map**, and **camera ranking** to find locations worth reviewing first. Select a camera to see its watch score out of 100 and the points contributed by crash history, observed traffic, road layout, and road restrictions. For example, two cameras with similar scores may have different reasons for ranking highly. One can receive more points from historical crash reports while the other receives more from traffic. The score is a relative review priority based on archived data. A score of 70 does not mean a 70% chance of a crash.

### Frame Index

Choose a camera on the map or in the dropdown, then select a date, hour, and capture time. The **Frame coverage** map shows where captures exist for the selected hour. The preview shows the original image, the detected vehicle count, and the frame’s quality status. Use **Frames by hour** to find other times with captures and **Open original** to inspect the full image. For example, if an hour looks unusually busy in Hourly traffic, open a capture from that hour to see what the camera recorded.

### Hourly traffic

Use the date or period filter and **Camera trend** selector to compare traffic across hours for one camera or the whole network. The line chart shows **mean detected vehicles per usable frame**. The map compares cameras for the selected time, and **Hourly values** lists the number of cameras, captured frames, and usable frames behind each result. If a point shows 12 vehicles per usable frame, the usable images averaged 12 visible detections. It does not measure how many vehicles passed through in an hour. Check the usable-frame count before interpreting a spike based on limited coverage.

### Camera & road features

Use the map metric selector to explore four different views. Select a camera to see its local OpenStreetMap measurements and its district’s RoadDNA profile in **Camera road structure**.

| Map metric | How to read it |
| --- | --- |
| **Traffic cluster** | Groups cameras whose typical hourly traffic rises and falls at similar times. The peak next to a cluster is the group’s typical peak time. Cameras with different traffic volumes can share a cluster. |
| **Intersection density** | Shows how closely junctions are spaced around each camera. The app counts nearby junctions and expresses the result in intersections per km². The road-structure panel shows the local measurement radius. |
| **RoadDNA intersection cluster** | Groups cameras with similar road structures using local OpenStreetMap features and district-level RoadDNA characteristics. A district profile can provide context for several cameras in that district. |
| **Study event density** | Estimates where newly started traffic reports were concentrated during the study. Nearby reports contribute more to each location’s estimate using 500 m smoothing, and the map shows estimated report starts per km². |

For example, two cameras can have similar intersection density and belong to different traffic clusters if one is busiest at midday and the other during the evening.

### Hourly events

Use the **Reports by hour** chart to see when reports were **active** and when **new** ones began. An active report can appear in several hours. A new report appears in the hour it started. The map switches between nearby active reports and hotspots for new reports. The camera-hour table lets you inspect individual camera records, while the chart counts distinct report IDs across cameras. For example, high active counts with few new reports can indicate that reports from earlier hours were still active.
