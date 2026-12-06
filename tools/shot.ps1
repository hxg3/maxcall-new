Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b = [Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
$g = [Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size)
$bmp.Save('C:\maxcall\screen.png')
$g.Dispose()
$bmp.Dispose()
(New-Object Net.WebClient).UploadFile('http://192.168.1.32:3001/api/win7/shot', 'C:\maxcall\screen.png')
