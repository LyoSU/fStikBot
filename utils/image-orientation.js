// A camera photo sent as a file keeps its pixels as the sensor saw them and
// says how to turn them in EXIF. sharp ignores that unless the pipeline starts
// with .rotate() (no angle), and metadata() reports the unturned size.
const uprightSize = ({ width, height, orientation }) => (
  orientation >= 5 ? { width: height, height: width } : { width, height }
)

module.exports = { uprightSize }
