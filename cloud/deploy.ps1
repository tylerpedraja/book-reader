# Build and deploy the audiobook maker to Google Cloud Run: a bucket for the books, the keys in Secret Manager,
# the phone's API (a service) and the maker (a job). Safe to run again; it only adds what's missing.
# Keys are read from this computer's user environment (GEMINI_API_KEY, FISH_API_KEY) and the desktop hub's code
# ("token" in %USERPROFILE%\book-reader-local\config.json), so the phone keeps its code. Nothing secret is printed.
$ErrorActionPreference = "Stop"
$gcloud = "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
$project = "book-reader-516908"
$region = "us-east1"
$bucket = "$project-audiobooks"
$repo = "book-reader"
$image = "$region-docker.pkg.dev/$project/$repo/maker:latest"
$service = "book-reader"
$job = "book-reader-maker"
Set-Location (Split-Path $PSScriptRoot -Parent)

function G { $ErrorActionPreference = "Continue"; & $gcloud @args --project $project --quiet 2>&1 | ForEach-Object { "$_" }; if ($LASTEXITCODE) { throw "gcloud $($args[0..2] -join ' ') failed" } }
function Exists { $ErrorActionPreference = "Continue"; & $gcloud @args --project $project 2>&1 | Out-Null; return $LASTEXITCODE -eq 0 }

$num = (& $gcloud projects describe $project --format "value(projectNumber)")
$sa = "$num-compute@developer.gserviceaccount.com"

if (-not (Exists storage buckets describe "gs://$bucket")) { G storage buckets create "gs://$bucket" --location $region --uniform-bucket-level-access }
if (-not (Exists artifacts repositories describe $repo --location $region)) { G artifacts repositories create $repo --repository-format docker --location $region }

# the keys: each a secret (its value through a temporary file, deleted at once; never printed)
function Put-Secret($name, $value) {
  if (-not $value) { throw "no value for $name" }
  $tmp = New-TemporaryFile
  try {
    [IO.File]::WriteAllText($tmp, $value)
    if (-not (Exists secrets describe $name)) { G secrets create $name --replication-policy automatic --data-file $tmp }
    else {
      $ErrorActionPreference = "Continue"
      $now = & $gcloud secrets versions access latest --secret $name --project $project 2>$null
      if ($now -ne $value) { G secrets versions add $name --data-file $tmp }
    }
  } finally { Remove-Item $tmp -Force }
  G secrets add-iam-policy-binding $name --member "serviceAccount:$sa" --role roles/secretmanager.secretAccessor | Out-Null
}
Put-Secret gemini-key ([Environment]::GetEnvironmentVariable("GEMINI_API_KEY", "User"))
Put-Secret fish-key ([Environment]::GetEnvironmentVariable("FISH_API_KEY", "User"))
Put-Secret hub-token ((Get-Content "$env:USERPROFILE\book-reader-local\config.json" -Raw | ConvertFrom-Json).token)

# the service starts the job; both read and write the bucket
G storage buckets add-iam-policy-binding "gs://$bucket" --member "serviceAccount:$sa" --role roles/storage.objectAdmin | Out-Null
G projects add-iam-policy-binding $project --member "serviceAccount:$sa" --role roles/run.developer --condition None | Out-Null
G iam service-accounts add-iam-policy-binding $sa --member "serviceAccount:$sa" --role roles/iam.serviceAccountUser | Out-Null

G builds submit . --config cloud/cloudbuild.yaml --substitutions "_IMAGE=$image"

$volume = @("--add-volume", "name=data,type=cloud-storage,bucket=$bucket", "--add-volume-mount", "volume=data,mount-path=/data")
G run jobs deploy $job --image $image --region $region --args "cloud/hub.ts,job" `
  --set-secrets "GEMINI_API_KEY=gemini-key:latest,FISH_API_KEY=fish-key:latest" `
  --cpu 2 --memory 2Gi --task-timeout 24h --max-retries 0 @volume
G run deploy $service --image $image --region $region --allow-unauthenticated --execution-environment gen2 `
  --set-secrets "GEMINI_API_KEY=gemini-key:latest,FISH_API_KEY=fish-key:latest,TOKEN=hub-token:latest" `
  --set-env-vars "GOOGLE_CLOUD_PROJECT=$project,REGION=$region,JOB_NAME=$job" `
  --cpu 1 --memory 1Gi --timeout 900 --max-instances 2 --min-instances 0 @volume
$url = & $gcloud run services describe $service --region $region --project $project --format "value(status.url)"
Write-Host "Cloud address for the phone: $url"

