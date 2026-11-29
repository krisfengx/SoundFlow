/**
 * A failed startup update check must not open a modal dialog.
 *
 * Upstream's `DoVersionCheck(false)` runs on launch and its catch block calls
 * `DialogHelper.ShowMessage`, so an offline or rate-limited api.github.com pops a
 * dialog over the window every start. The explicit "check for updates" action
 * passes `true` and keeps reporting failures.
 *
 * Declarative so the patch survives upstream line shifts: the script verifies the
 * "before" text exists (context drift fails loudly) and skips when already applied.
 */
export default {
  id: 'startup-update-check-is-silent',
  file: 'MusicLyricApp/ViewModels/MainWindowViewModel.cs',
  replaces: [
    {
      from: `        catch (Exception ex)
        {
            await DialogHelper.ShowMessage(ex);
        }
        finally
        {
            _inCheckVersion = false;
        }`,
      to: `        catch (Exception ex)
        {
            // The startup probe must never interrupt the session: a rate-limited or
            // offline api.github.com would otherwise pop a modal dialog on launch.
            // Only an explicit "check for updates" reports the failure.
            if (showMessageIfNotExistLatestVersion)
            {
                await DialogHelper.ShowMessage(ex);
            }
        }
        finally
        {
            _inCheckVersion = false;
        }`,
    },
  ],
}
