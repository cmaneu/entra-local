// Microsoft Graph .NET SDK smoke-test for the Graph user writes (GRAPH_WRITES).
//
// Drives the real SDK (Microsoft.Graph 6.5.0 + Azure.Identity 1.21.0) against a running emulator:
//   - ClientSecretCredential with AuthorityHost = the emulator origin and DisableInstanceDiscovery
//     (client credentials, no egress to login.microsoftonline.com);
//   - GraphServiceClient with the base URL "<origin>/v1.0". The SDK's batch serializer drops the first
//     five characters of the base path, so "/v1.0" must be the first path segment;
//   - a 25-row create batch in two posts (valid, duplicate and short-password rows), a delete batch
//     (204 + 404), a deleted-items batch (204 + 404), PATCH accountEnabled, revokeSignInSessions and a
//     missing-user error.
// Trust is pinned to the emulator's self-signed certificate (thumbprint match), for both the token
// and the Graph calls. Inputs come from environment variables. Prints one result line
// ("GRAPH_SDK_SMOKE: PASS ..." / "GRAPH_SDK_SMOKE: FAIL ...") and exits non-zero on any failure.

using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
using Azure.Core.Pipeline;
using Azure.Identity;
using Microsoft.Graph;
using Microsoft.Graph.Models;
using Microsoft.Graph.Models.ODataErrors;
using Microsoft.Kiota.Abstractions;
using Microsoft.Kiota.Abstractions.Authentication;
using Microsoft.Kiota.Authentication.Azure;

const string Tag = "GRAPH_SDK_SMOKE";
const string ConflictPrefix = "Another object with the same value for property";
const string ComplexityMessage =
    "The specified password does not comply with password complexity requirements. Please provide a different password.";

static string Require(string name)
{
    var value = Environment.GetEnvironmentVariable(name);
    if (string.IsNullOrWhiteSpace(value))
    {
        throw new InvalidOperationException($"missing required env var {name}");
    }
    return value;
}

static void Check(bool condition, string what)
{
    if (!condition)
    {
        throw new InvalidOperationException($"check failed: {what}");
    }
}

try
{
    var origin = Require("EMU_ORIGIN").TrimEnd('/'); // https://localhost:<port>
    var tenantId = Require("EMU_TENANT_ID");
    var clientId = Require("EMU_CLIENT_ID");
    var clientSecret = Require("EMU_CLIENT_SECRET");
    var certPath = Require("EMU_CERT_PATH");
    var domain = Require("EMU_DOMAIN");
    var extensionAppId = Require("EMU_EXTENSION_APP_ID").Replace("-", "");

    var trusted = X509Certificate2.CreateFromPem(File.ReadAllText(certPath));
    bool TrustEmulator(HttpRequestMessage _, X509Certificate2? cert, X509Chain? __, SslPolicyErrors ___) =>
        cert is not null && cert.Thumbprint == trusted.Thumbprint;
    HttpClientHandler PinnedHandler() => new() { ServerCertificateCustomValidationCallback = TrustEmulator };

    var credential = new ClientSecretCredential(
        tenantId,
        clientId,
        clientSecret,
        new ClientSecretCredentialOptions
        {
            AuthorityHost = new Uri(origin + "/"),
            DisableInstanceDiscovery = true,
            Transport = new HttpClientTransport(new HttpClient(PinnedHandler())),
        }
    );

    var scopes = new[] { "https://graph.microsoft.com/.default" };
    var authProvider = new AzureIdentityAuthenticationProvider(credential, scopes: scopes);
    var http = GraphClientFactory.Create(finalHandler: PinnedHandler());
    var adapter = new BaseGraphRequestAdapter(authProvider, httpClient: http);
    var graph = new GraphServiceClient(adapter, origin + "/v1.0");

    var runId = Guid.NewGuid().ToString("N")[..8];

    RequestInformation CreateRequest(string login, string password) =>
        graph.Users.ToPostRequestInformation(
            new User
            {
                DisplayName = $"Smoke {login}",
                Identities =
                [
                    new ObjectIdentity { SignInType = "emailAddress", Issuer = domain, IssuerAssignedId = $"{login}@example.dev" },
                    new ObjectIdentity { SignInType = "userName", Issuer = domain, IssuerAssignedId = login },
                ],
                Mail = $"{login}@example.dev",
                PasswordProfile = new PasswordProfile { Password = password, ForceChangePasswordNextSignIn = false },
                PasswordPolicies = "DisablePasswordExpiration",
                AdditionalData = new Dictionary<string, object> { [$"extension_{extensionAppId}_Login"] = login },
            }
        );

    // --- create batches: 25 rows, 20 + 5 --------------------------------------------------------
    var logins = Enumerable.Range(0, 25).Select(i => $"smoke{runId}x{i}").ToList();
    // Row 21 repeats the login of row 0 (a conflict), row 22 has a short password.
    var rows = logins
        .Select((login, i) => (Login: i == 21 ? logins[0] : login, Password: i == 22 ? "short" : "Passw0rd!x"))
        .ToList();

    var created = new Dictionary<string, string>(); // login -> id
    var failures = new List<(int Row, string Message)>();
    for (var start = 0; start < rows.Count; start += 20)
    {
        var chunk = rows.Skip(start).Take(20).ToList();
        var batch = new BatchRequestContentCollection(graph);
        var requestIds = new List<string>();
        foreach (var row in chunk)
        {
            requestIds.Add(await batch.AddBatchRequestStepAsync(CreateRequest(row.Login, row.Password)));
        }
        var response = await graph.Batch.PostAsync(batch, CancellationToken.None);
        for (var i = 0; i < chunk.Count; i++)
        {
            try
            {
                var user = await response.GetResponseByIdAsync<User>(requestIds[i]);
                Check(Guid.TryParse(user.Id, out _), $"row {start + i}: id is a GUID");
                created[chunk[i].Login] = user.Id!;
            }
            catch (ServiceException ex)
            {
                var message = System.Text.Json.JsonDocument.Parse(ex.RawResponseBody!)
                    .RootElement.GetProperty("error").GetProperty("message").GetString()!;
                failures.Add((start + i, message));
            }
        }
    }
    Check(created.Count == 23, $"23 users created, got {created.Count}");
    Check(failures.Count == 2, $"2 rows failed, got {failures.Count}");
    Check(failures.Any(f => f.Row == 21 && f.Message.StartsWith(ConflictPrefix)), "duplicate row is a conflict");
    Check(failures.Any(f => f.Row == 22 && f.Message == ComplexityMessage), "short password row is refused");

    // Read back: the extension attribute and identities.
    var first = created[logins[0]];
    var read = await graph.Users[first].GetAsync(r =>
        r.QueryParameters.Select = ["id", "identities", $"extension_{extensionAppId}_Login"]);
    Check(read?.Identities?.Count == 2, "two identities read back");
    Check(read?.AdditionalData[$"extension_{extensionAppId}_Login"]?.ToString() == logins[0], "extension read back");

    // --- delete batch: 204 for existing users, 404 for a missing one ----------------------------
    async Task<List<HttpStatusCode?>> DeleteBatch(IEnumerable<string> ids, Func<string, RequestInformation> request)
    {
        var batch = new BatchRequestContentCollection(graph);
        var requestIds = new List<string>();
        foreach (var id in ids)
        {
            requestIds.Add(await batch.AddBatchRequestStepAsync(request(id)));
        }
        var response = await graph.Batch.PostAsync(batch, CancellationToken.None);
        var statuses = await response.GetResponsesStatusCodesAsync();
        return requestIds.Select(id => statuses.TryGetValue(id, out var s) ? (HttpStatusCode?)s : null).ToList();
    }

    var toDelete = created.Values.Take(3).ToList();
    var missing = Guid.NewGuid().ToString();
    var deleted = await DeleteBatch(toDelete.Append(missing), id => graph.Users[id].ToDeleteRequestInformation());
    Check(
        deleted.SequenceEqual(new HttpStatusCode?[] { HttpStatusCode.NoContent, HttpStatusCode.NoContent, HttpStatusCode.NoContent, HttpStatusCode.NotFound }),
        $"delete batch statuses: {string.Join(",", deleted)}"
    );

    // --- deleted items batch: 204 for deleted users, 404 for an unknown id ----------------------
    var purged = await DeleteBatch(toDelete.Append(missing), id => graph.Directory.DeletedItems[id].ToDeleteRequestInformation());
    Check(
        purged.SequenceEqual(new HttpStatusCode?[] { HttpStatusCode.NoContent, HttpStatusCode.NoContent, HttpStatusCode.NoContent, HttpStatusCode.NotFound }),
        $"deleted items batch statuses: {string.Join(",", purged)}"
    );

    // --- disable and revoke ---------------------------------------------------------------------
    var target = created[logins[5]];
    await graph.Users[target].PatchAsync(new User { AccountEnabled = false });
    var disabled = await graph.Users[target].GetAsync(r => r.QueryParameters.Select = ["id", "accountEnabled"]);
    Check(disabled?.AccountEnabled == false, "account disabled");

    var revoked = await graph.Users[target].RevokeSignInSessions.PostAsRevokeSignInSessionsPostResponseAsync();
    Check(revoked?.Value == true, "revokeSignInSessions returns true");

    // --- a missing user is an ODataError 404 with Request_ResourceNotFound ----------------------
    try
    {
        await graph.Users[Guid.NewGuid().ToString()].PatchAsync(new User { DisplayName = "x" });
        Check(false, "PATCH of a missing user must fail");
    }
    catch (ODataError error)
    {
        Check(error.ResponseStatusCode == 404, $"missing user status {error.ResponseStatusCode}");
        Check(error.Error?.Code == "Request_ResourceNotFound", $"missing user code {error.Error?.Code}");
    }

    Console.WriteLine($"{Tag}: PASS created={created.Count} conflicts={failures.Count} deleted={toDelete.Count}");
    return 0;
}
catch (Exception ex)
{
    Console.WriteLine($"{Tag}: FAIL {ex.GetType().Name}: {ex.Message}");
    return 1;
}
